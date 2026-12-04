import { describe, expect, it } from 'vitest'
import { processingLogFor, trackLogEntry } from './processingLog'

const person = (fullName, username) => ({ fullName, username })

// 3117/SCT-ĐCKS: the extension observed it while the department leader held it,
// so its snapshot stops at the clerk; the eOffice track log has the whole route.
const document3117 = {
  observedAt: '2026-10-02T04:01:22.263Z',
  observation: {
    timeline: [{ TT: '1', 'Người gửi': 'Văn thư xã Thiện Tân (vanthu-xathientan)', 'Thời gian': '01/10/2026 22:06' }],
  },
  statusSync: {
    lastSyncedAt: '2026-12-04T03:00:00.000Z',
    trackLogs: [
      {
        id: '2529263', sequence: 3, action: 'Chuyển tiếp văn bản', content: 'Thao tác: Chuyển tiếp văn bản', comment: '',
        sender: person('Phạm Văn Tuyển', 'pvtuyen.lsn'),
        receiver: person('Hoàng Thị Vân', 'htvan-06.lsn'),
        recipients: [person('Hoàng Thị Vân', 'htvan-06.lsn')],
        receivedAt: '02/10/2026 11:01', processingAt: '03/10/2026 09:30', completedAt: '03/10/2026 09:32',
      },
      {
        id: '2527868', sequence: 1, action: 'Chuyển xử lý', comment: '',
        sender: person('Văn thư xã Thiện Tân', 'vanthu-xathientan'),
        recipients: [person('Chánh văn Phòng xã Thiện Tân', 'chanhvanphong-xathientan')],
        receivedAt: null, processingAt: '01/10/2026 22:05', completedAt: '01/10/2026 22:06',
      },
      {
        id: '2528364', sequence: 2, action: 'Chuyển tiếp văn bản', comment: 'Giao phòng Kinh tế',
        sender: person('Chánh văn Phòng xã Thiện Tân', 'chanhvanphong-xathientan'),
        recipients: [person('Phạm Văn Tuyển', 'pvtuyen.lsn')],
        receivedAt: '01/10/2026 22:06', processingAt: '02/10/2026 11:00', completedAt: '02/10/2026 11:01',
      },
    ],
  },
}

describe('processingLogFor', () => {
  it('shows the eOffice track log, in order, rather than the extension snapshot', () => {
    const log = processingLogFor(document3117)
    expect(log.source).toBe('EOFFICE')
    expect(log.syncedAt).toBe('2026-12-04T03:00:00.000Z')
    expect(log.entries.map((entry) => [entry['Người gửi'], entry['Người nhận']])).toEqual([
      ['Văn thư xã Thiện Tân', 'Chánh văn Phòng xã Thiện Tân'],
      ['Chánh văn Phòng xã Thiện Tân', 'Phạm Văn Tuyển'],
      ['Phạm Văn Tuyển', 'Hoàng Thị Vân'],
    ])
    expect(log.entries[2]).toMatchObject({
      TT: '3',
      'Mã nhật ký': '2529263',
      'Thao tác': 'Chuyển tiếp văn bản',
      'Nội dung': '',
      'Thời gian': '03/10/2026 09:32',
      'Chưa xử lý': '02/10/2026 11:01',
      'Đã xử lý': '03/10/2026 09:32',
    })
    expect(log.entries[1]['Nội dung']).toBe('Giao phòng Kinh tế')
  })

  it('falls back to the extension snapshot, marked as such, when there is no track log', () => {
    const log = processingLogFor({ ...document3117, statusSync: { trackLogs: [] } })
    expect(log.source).toBe('EXTENSION')
    expect(log.syncedAt).toBe('2026-10-02T04:01:22.263Z')
    expect(log.entries).toBe(document3117.observation.timeline)
  })

  it('has nothing to show for a document with neither', () => {
    expect(processingLogFor({ observation: {}, statusSync: {} })).toEqual({ source: 'NONE', syncedAt: null, entries: [] })
    expect(processingLogFor(null).source).toBe('NONE')
  })
})

describe('trackLogEntry', () => {
  it('names a long recipient list briefly', () => {
    const recipients = Array.from({ length: 90 }, (_, index) => person(`Người ${index + 1}`))
    const entry = trackLogEntry({ sequence: 2, action: 'Chuyển tiếp văn bản', sender: person('CVP'), recipients })
    expect(entry['Người nhận']).toBe('Người 1, Người 2, Người 3, Người 4, Người 5, Người 6 và 84 người khác')
  })

  it('uses the receiver when a log has no recipient list', () => {
    expect(trackLogEntry({ receiver: person('Hoàng Thị Vân') })['Người nhận']).toBe('Hoàng Thị Vân')
  })
})
