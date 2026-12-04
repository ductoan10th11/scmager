# Changelog

Ghi lại các thay đổi đáng chú ý của eWork. Định dạng theo [Keep a Changelog](https://keepachangelog.com/vi/1.1.0/). Mục mới nhất đặt trên cùng.

## [2026-12-04] Nhật ký xử lý hiển thị track log eOffice thật

### Sửa lỗi
- Phần **Nhật ký xử lý** trong chi tiết văn bản (page Văn bản, Nhiệm vụ đã bỏ) hiển thị `observation.timeline`: ảnh chụp trang văn bản lúc extension ghi nhận, không cập nhật sau đó. Văn bản ghi nhận khi còn ở Trưởng phòng vì thế không thấy bước Trưởng phòng → chuyên viên (ví dụ 3117/SCT-ĐCKS thiếu dòng 03/10 09:32 Phạm Văn Tuyển → Hoàng Thị Vân).
- Nay hiển thị track log eOffice (`statusSync.trackLogs`) theo thứ tự bước: người gửi, người nhận, thao tác, ý kiến, thời điểm nhận/xử lý/hoàn tất, mã nhật ký, kèm giờ đồng bộ. Danh sách người nhận dài được rút gọn ("… và N người khác").
- Văn bản chưa có track log vẫn hiện ảnh chụp của extension, kèm cảnh báo "Chưa có track log eOffice … có thể thiếu các bước sau đó".
- Code: `apps/web/src/features/office-documents/processingLog.js` (+ test).

## [2026-12-04] Bật lại đồng bộ track log eOffice (chỉ track log)

### Sửa lỗi
- Đồng bộ track log văn bản đến ngừng từ 2026-10-24: phiên eOffice hết hạn, đăng nhập lại cần Chromium (Playwright) mà container `sc-api` (`node:20-slim`) không có (`Executable doesn't exist at /root/.cache/ms-playwright/...`). Từ đó văn bản cuối tháng 10, toàn bộ tháng 11 và 12 (~1.950) không có track log, nên Người làm/KPI dừng ở Trưởng phòng và thiếu trạng thái hoàn thành.
- `sc-api` nay chạy image `scmager-runtime:node20-pw1.61.1` (`ops/Dockerfile.node-playwright`): `node:20-slim` + Chromium headless shell 1228 ở `/ms-playwright`, khớp Playwright 1.61.1 của apps/api. Tạo lại container không còn mất trình duyệt. Đổi phiên bản Playwright thì build lại image với `PLAYWRIGHT_VERSION` mới.

### Thay đổi
- `EXTENSION_STATUS_SYNC_ENABLED=true` (tắt từ 2026-11-12). Nhịp giữ nguyên: 15 văn bản/đợt ~15 phút, nghỉ ~3–6 giây giữa mỗi lần đọc; bù hết mất khoảng 1,5 ngày.
- Cờ mới `OUTGOING_PRODUCT_SYNC_ENABLED` (đặt `false`): đợt chạy chỉ đồng bộ track log. Phần đồng bộ sản phẩm (tạo/sửa văn bản đi, cập nhật văn bản đến, liên kết kết quả, duyệt điểm) không chạy.
- Đồng bộ chỉ ghi khối `statusSync` (track log, tình trạng, luồng xử lý) của văn bản đến đã có; không tạo, sửa nội dung hay xóa văn bản. Đọc eOffice bằng lệnh chỉ đọc `getDcmTrackActivitiLog`.
- Mỗi đợt ghi một dòng `[ingest-cron] sprint {...}` vào log container: `docker logs sc-api | grep ingest-cron`.

### Kiểm tra
- Trước khi bật: container tạm, không kết nối DB, đăng nhập eOffice và đọc track log 3 văn bản (3117/SCT-ĐCKS có dòng 03/10 09:32 Phạm Văn Tuyển → Hoàng Thị Vân).
- Đợt đầu: 15/15 đồng bộ, 0 lỗi; ngoài `statusSync` không có bản ghi nào khác bị tạo/sửa.
- Quay lui: `backups/deploy-tracklog-sync-20261204T025538Z/` (`env`, `docker-compose.yml`, `api-dist.tgz`), rồi `docker compose up -d --no-deps api`.

## [2026-12-04] Văn bản đến: "Người làm" theo chuyên viên ở cả hai đường giao việc

### Sửa lỗi
- Bộ lọc và cột **Người làm** (page Văn bản, Nhiệm vụ đã bỏ) dừng ở người nhận chính trên eOffice. Với văn bản đi **CVP → Trưởng phòng → chuyên viên**, người nhận chính là Trưởng phòng, nên chuyên viên lọc theo tên mình không thấy văn bản (ví dụ Hoàng Thị Vân, 16–30/09: 0 thay vì 6), dù KPI vẫn tính cho chuyên viên. Lỗi có từ 2026-11-05 (`14ba21f`).
- Nay có hai đường, đều ra chuyên viên: **CVP → chuyên viên** (người nhận chính là chuyên viên) và **CVP → Trưởng phòng → chuyên viên** (người nhận chính là người chỉ chuyển tiếp: Trưởng phòng, CVP, lãnh đạo, văn thư; khi đó lấy chuyên viên đầu tiên văn bản đến tay, giống KPI). Người cùng nhận không tính; lãnh đạo giao tay vẫn thắng; Trưởng phòng chưa chuyển cho ai thì vẫn là Trưởng phòng.
- API danh sách trả thêm `tracking.performerName`, web hiển thị cột Người làm từ đó để cột và bộ lọc luôn khớp.

### Lưu ý
- Khoảng 500 văn bản đến đổi Người làm từ Trưởng phòng sang chuyên viên. Văn bản sau ~25/10 chưa có track log (worker đồng bộ tình trạng đang tắt) nên chưa biết Trưởng phòng chuyển cho ai và vẫn đứng tên Trưởng phòng.
- Bản `dist` trước deploy: `backups/deploy-nguoi-lam-20261204T023541Z/{api-dist,web-dist}.tgz`.

## [2026-12-03] Sản phẩm (văn bản đi): bỏ bộ lọc, ghi lại toàn bộ

### Thay đổi
- Bỏ bộ lọc loại sản phẩm độc lập không điểm, không rework ở cả 2 nơi trong `office-document-context.service.ts`:
  - Khâu nhập (`upsertOfficeDocumentContext`): bỏ skip `STANDALONE_WITHOUT_SCORE_OR_REWORK`, nay mọi văn bản đi đều được lưu.
  - Khâu liệt kê (`listOfficeDocumentContexts`): bỏ đoạn ẩn sản phẩm độc lập không điểm/rework, nay page Sản phẩm hiện toàn bộ.
- Các bộ lọc khác của văn bản đến không đổi (hạn xử lý, nhiệm vụ đã bỏ, quyền xem).

### Lưu ý dữ liệu
- 9 sản phẩm độc lập không điểm/rework đã có sẵn trong DB sẽ hiện ngay.
- Sản phẩm trước đây bị bỏ qua khi nhập (hoặc đã bị script dọn trước đó) chưa có trong DB; chúng chỉ xuất hiện lại khi extension/eOffice đồng bộ lại các văn bản đi đó.

## [2026-12-03] Tự loại bỏ nhiệm vụ không có ghi chú nguồn

### Thêm mới
- Khi extension gửi một văn bản đến có ghi chú nguồn (`observation.comment`) dưới 10 ký tự, ví dụ rỗng hoặc `[GV]`, hệ thống tự chuyển nhiệm vụ sang **Nhiệm vụ đã bỏ** với lý do "Giao việc nhầm". Người thực hiện được ghi là "Hệ thống (tự động)". Ghi chú dạng `Điểm: x` luôn được giữ lại.
- Quy tắc không áp dụng cho nhiệm vụ đang chờ duyệt loại bỏ, đã có kết quả, đang có khiếu nại điểm chờ duyệt, hoặc đã từng được lãnh đạo khôi phục hay từ chối loại bỏ. Nhiệm vụ tạo tay và nhập tay từ eOffice cũng không bị áp dụng.
- Nhiệm vụ do hệ thống loại bỏ sẽ tự khôi phục khi lần đồng bộ sau mang về ghi chú nguồn đủ dài. Nhiệm vụ do người loại bỏ thì không tự khôi phục.
- Không gửi thông báo cho người làm.

### Dữ liệu
- Đã loại bỏ hàng loạt 1.397 nhiệm vụ cũ theo cùng tiêu chí, người thực hiện ghi là "Hệ thống (loại bỏ hàng loạt)". Bản sao trước khi sửa: `backups-db/officedocumentcontexts-before-bulk-discard-20261203-014957.archive.gz`.

### Thay đổi — Giãn cách worker đồng bộ tình trạng văn bản
- Worker đọc tracklog (`runExtensionStatusOnlyIngest`) giờ nghỉ ngẫu nhiên giữa mỗi lần đọc thay vì bắn một loạt liên tiếp, để không bị eOffice nhận diện là bot. Mặc định: batch 15 văn bản/sprint (trước là 25), nghỉ ~4,5s ±35% (khoảng 3–6s) giữa mỗi văn bản. Nhịp sprint 15 phút giữ nguyên.
- Biến môi trường mới: `EXTENSION_STATUS_INGEST_REQUEST_DELAY_MS` (mặc định 4500), `EXTENSION_STATUS_INGEST_REQUEST_JITTER_PERCENT` (mặc định 35). Đặt delay = 0 để tắt giãn cách. `EXTENSION_STATUS_INGEST_BATCH_SIZE` mặc định đổi 25 → 15.
- Chưa bật lại worker: cờ `EXTENSION_STATUS_SYNC_ENABLED` vẫn để `false`.

## [2026-11-25] Loại bỏ nhiệm vụ và page Nhiệm vụ đã bỏ

Spec: `_bmad-output/implementation-artifacts/spec-office-document-discard.md`

### Thêm mới
- Nút **Loại bỏ** trong modal chi tiết nhiệm vụ (page Văn bản, tab Nhiệm vụ).
  - Lãnh đạo (Trưởng phòng của người làm, Chánh văn phòng, Lãnh đạo xã, Admin) loại bỏ ngay, bắt buộc nhập lý do. Nhiệm vụ không tính KPI và người làm nhận thông báo.
  - Chuyên viên phụ trách bấm **Loại bỏ** thì gửi đề nghị cho lãnh đạo duyệt (luồng "việc không cần làm" cũ).
- Page **KPI → Nhiệm vụ đã bỏ** (`/discarded-tasks`) liệt kê các nhiệm vụ đã loại bỏ, cùng giao diện, bộ lọc và chi tiết với page Văn bản. Lãnh đạo khôi phục từ panel trong chi tiết.
- API `POST /api/office-document-contexts/:id/not-required/discard` (body `{ reason }`). Trả 403 khi không đủ quyền, 400 khi thiếu hoặc quá dài lý do hay không phải văn bản đến, 409 khi đang chờ duyệt, đã bỏ hoặc đã có kết quả.
- Lịch sử loại bỏ có thêm hành động `DISCARDED`.
- Không loại bỏ được nhiệm vụ đang có khiếu nại điểm chờ duyệt (409).
- Khi khôi phục một nhiệm vụ do lãnh đạo loại bỏ trực tiếp, người làm nhận thông báo (luồng cũ chỉ báo cho người đề nghị).

### Thay đổi
- `GET /api/office-document-contexts` mặc định không trả về nhiệm vụ đã loại bỏ (`notRequired.status = CONFIRMED`). Muốn xem thì truyền `notRequiredState=CONFIRMED`. Danh sách nhiệm vụ trong side panel extension vì vậy cũng không còn hiện các việc đã bỏ (báo cáo quá hạn vốn đã loại chúng từ trước).
- Page Văn bản bỏ chip lọc "Không cần làm" (đã chuyển sang page Nhiệm vụ đã bỏ) và giữ chip "Chờ xem xét".
- Đổi nhãn: "Chuyển lại lãnh đạo (việc không cần làm)" thành "Loại bỏ"; "Đã xác nhận không cần làm" thành "Đã loại bỏ".
- Ẩn nút "Khai báo việc" và "Thêm sản phẩm" với nhiệm vụ đã loại bỏ (API vốn đã chặn). Page Nhiệm vụ đã bỏ ẩn chip lọc theo hạn xử lý (việc đã bỏ không còn tính hạn).
- Thông báo: đổi nhãn "Việc không cần làm" thành "Nhiệm vụ đã loại bỏ" (icon cấm, màu xám).
