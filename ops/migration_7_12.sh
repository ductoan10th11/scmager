#!/usr/bin/env bash
# Migration 7-12, step 6 (K1–K4). Run from the repository root, one step at a time:
#
#   ops/migration_7_12.sh backup         mongodump of the scmager database into .backups/
#   ops/migration_7_12.sh restore-check  restores the newest backup into scmager_restore_check,
#                                        compares document counts with the live database, then drops it
#   ops/migration_7_12.sh wipe-dry-run   lists what the wipe keeps and empties; changes nothing
#   ops/migration_7_12.sh wipe-apply     stops sc-api and sc-worker, empties the old data, starts them again
#   ops/migration_7_12.sh check          step 7, read only: checks the documents received since the wipe
#
# The wipe runs the compiled script, so build the API first (pnpm --filter api build).
set -euo pipefail

DB=scmager
CHECK_DB=scmager_restore_check
MONGO=sc-mongodb8
BACKUP_DIR=.backups

mongo_exec() {
  # Credentials stay inside the Mongo container; they are never printed here.
  docker exec -i "$MONGO" sh -c "$1"' -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin '"$2"
}

newest_backup() {
  ls -1t "$BACKUP_DIR"/scmager-before-7-12-*.archive.gz 2>/dev/null | head -1
}

counts() {
  mongo_exec mongosh "--quiet --eval '
    const d = db.getSiblingDB(\"$1\");
    d.getCollectionNames().sort().forEach((n) => print(n + \"\t\" + d.getCollection(n).countDocuments()));
  '"
}

case "${1:-}" in
  backup)
    mkdir -p "$BACKUP_DIR"
    chmod 700 "$BACKUP_DIR" 2>/dev/null || sudo -n chmod 700 "$BACKUP_DIR"
    file="$BACKUP_DIR/scmager-before-7-12-$(date -u +%Y%m%dT%H%M%SZ).archive.gz"
    mongo_exec mongodump "--db $DB --archive --gzip" > "$file"
    chmod 600 "$file"
    sha256sum "$file" > "$file.sha256"
    ls -l "$file"
    cat "$file.sha256"
    ;;
  restore-check)
    file="$(newest_backup)"
    [ -n "$file" ] || { echo "No backup in $BACKUP_DIR" >&2; exit 1; }
    sha256sum -c "$file.sha256"
    mongo_exec mongosh "--quiet --eval 'db.getSiblingDB(\"$CHECK_DB\").dropDatabase()'" >/dev/null
    mongo_exec mongorestore "--archive --gzip --nsFrom '$DB.*' --nsTo '$CHECK_DB.*'" < "$file"
    live="$(counts "$DB")"
    restored="$(counts "$CHECK_DB")"
    mongo_exec mongosh "--quiet --eval 'db.getSiblingDB(\"$CHECK_DB\").dropDatabase()'" >/dev/null
    if [ "$live" = "$restored" ]; then
      echo "Restore check OK: every collection has the same document count."
      echo "$restored"
    else
      echo "Restore check FAILED: counts differ (live left, restored right)." >&2
      diff <(echo "$live") <(echo "$restored") >&2 || true
      exit 1
    fi
    ;;
  wipe-dry-run)
    docker exec -w /app/apps/api sc-api node dist/src/scripts/wipe-migration-7-12.js
    ;;
  wipe-apply)
    file="$(newest_backup)"
    [ -n "$file" ] || { echo "Back up first: no backup in $BACKUP_DIR" >&2; exit 1; }
    echo "Newest backup: $file"
    docker stop sc-worker sc-api
    # Whatever happens to the wipe, the app comes back up.
    trap 'docker start sc-api sc-worker' EXIT
    # A one-off container with sc-api's image, code and settings, so the wipe runs
    # while nothing else is writing to the database.
    docker run --rm --network "$(docker inspect sc-api --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}')" \
      --env-file <(docker inspect sc-api --format '{{range .Config.Env}}{{println .}}{{end}}') \
      -v "$PWD:/app" -w /app/apps/api \
      "$(docker inspect sc-api --format '{{.Config.Image}}')" \
      node dist/src/scripts/wipe-migration-7-12.js --apply --confirm="$DB"
    ;;
  check)
    mongo_exec mongosh "--quiet --eval '
      const d = db.getSiblingDB(\"$DB\");
      const c = d.officedocumentcontexts;
      const n = (filter) => c.countDocuments(filter);
      const products = { pageType: { \$in: [\"outgoing\", \"outgoing_c2\"] } };
      print(\"documents by type:\", JSON.stringify(c.aggregate([{ \$group: { _id: \"\$pageType\", n: { \$sum: 1 } } }]).toArray()));
      print(\"A6  incoming with a score (want 0):\", n({ pageType: \"incoming\", \"management.manualScore\": { \$ne: null } }));
      print(\"    incoming without an owner:\", n({ pageType: \"incoming\", \"management.assignment.userId\": null }));
      print(\"    incoming completed by a publication:\", n({ pageType: \"incoming\", \"management.businessCompletion.evidenceType\": \"PUBLICATION\" }));
      print(\"A5  products by score source:\", JSON.stringify(c.aggregate([{ \$match: products }, { \$group: { _id: \"\$management.product.scoreSource\", n: { \$sum: 1 } } }]).toArray()));
      print(\"C1  products scoring 0:\", n({ ...products, \"management.manualScore\": 0 }));
      print(\"    products without documentForm:\", n({ ...products, \"observation.documentForm\": { \$in: [null, \"\"] } }));
      print(\"    products without an organization:\", n({ ...products, organizationId: null }));
      print(\"    products without a drafter matched:\", n({ ...products, \"management.assignment.userId\": null }));
      print(\"F   products published:\", n({ ...products, \"management.publication.published\": true }));
      print(\"K3  records created before the cutoff (want 0):\", n({ createdAt: { \$lt: new Date(\"2026-12-08T17:00:00Z\") } }));
      c.find(products).sort({ createdAt: -1 }).limit(10).forEach((x) => print(\"   \", x.pageType, x.externalDocumentId,
        \"form=\" + (x.observation?.documentForm || \"-\"), \"point=\" + x.management?.manualScore,
        x.management?.product?.scoreSource, x.management?.publication?.published ? \"published \" + (x.observation?.publishedDate || \"\") : \"draft\"));
    '"
    ;;
  *)
    sed -n '2,10p' "$0"
    exit 1
    ;;
esac
