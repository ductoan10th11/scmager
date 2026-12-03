# Báo cáo hệ thống eWork — Quản lý công việc và đánh giá KPI cấp xã

> **Đơn vị áp dụng:** UBND Xã Thiện Tân
> **Thời gian vận hành được báo cáo:** 22/7/2026 – 02/12/2026
> **Ngày lập:** 02/12/2026

---

## 1. Giới thiệu

eWork là hệ thống quản lý công việc và đánh giá kết quả thực hiện nhiệm vụ cho cơ quan hành chính cấp xã. Hệ thống kết nối với phần mềm quản lý văn bản eOffice tỉnh Lạng Sơn: văn bản đến được tự động chuyển thành nhiệm vụ có hạn xử lý và người chịu trách nhiệm. Kết quả xử lý được ghi nhận và tính điểm KPI hằng tháng theo đúng mẫu đánh giá hiện hành (Phụ lục 4).

Hệ thống phục vụ 5 nhóm người dùng: Lãnh đạo UBND xã, Chánh Văn phòng, Lãnh đạo phòng, Chuyên viên và Quản trị hệ thống. Mỗi người chỉ thấy và xử lý dữ liệu trong phạm vi trách nhiệm của mình.

## 2. Hệ thống làm được gì

| Nhóm chức năng | Nội dung |
|---|---|
| **Tiếp nhận văn bản tự động** | Tiện ích trình duyệt gắn trên eOffice tự đưa văn bản đến, văn bản đi lên eWork. Không phải nhập lại. Hệ thống đọc luồng chuyển văn bản để biết ai đang giữ, ai là người xử lý chính, văn bản đã hoàn thành hay chưa. |
| **Theo dõi nhiệm vụ và hạn xử lý** | Mỗi nhiệm vụ có hạn, người xử lý và trạng thái: đúng hạn, trễ hạn, còn hạn, quá hạn. Lãnh đạo xem toàn bộ nhiệm vụ theo phòng, theo người, theo thời gian. |
| **Ghi nhận kết quả** | Chuyên viên nộp văn bản đi làm kết quả cho nhiệm vụ. Kết quả được duyệt theo cấp: Lãnh đạo phòng, rồi Chánh Văn phòng hoặc Lãnh đạo xã. Có thể trả lại kèm ý kiến để làm lại. |
| **Lịch công việc** | Ghi nhận cả công việc không xuất phát từ văn bản. Cán bộ tự khai báo hoặc lãnh đạo giao việc trực tiếp; việc được duyệt, nộp kết quả và xác nhận hoàn thành. |
| **Đánh giá KPI hằng tháng** | Tự tính điểm của từng người theo quy tắc: trừ 25% điểm cho mỗi lần làm lại và mỗi ngày làm việc trễ hạn. Nhập và xuất bảng điểm đúng mẫu Phụ lục 4 (Excel), có điểm đánh giá của lãnh đạo đối với lãnh đạo phòng. |
| **Xử lý ngoại lệ minh bạch** | Cán bộ được khiếu nại điểm hoặc đề nghị loại bỏ nhiệm vụ không cần thực hiện. Lãnh đạo xem xét, quyết định, và mọi quyết định đều lưu lịch sử. |
| **Báo cáo điều hành** | Báo cáo văn bản quá hạn; báo cáo văn bản chậm giao việc tại cấp phòng; bảng điều hành chung. Các báo cáo xuất được ra Excel. |
| **Báo cáo kinh tế – xã hội** | Tải lên báo cáo (PDF/Word). Hệ thống dùng trí tuệ nhân tạo để trích 19 chỉ tiêu chuẩn và hiển thị theo lĩnh vực. |
| **Trợ lý AI** | Tạo việc trong lịch công việc bằng hội thoại tiếng Việt, kèm xác nhận trước khi tạo. |
| **Thông báo tức thời** | Người liên quan được báo ngay khi được giao việc, khi có kết quả cần duyệt, có việc bị trả lại hoặc có văn bản chờ chấm điểm. |

## 3. Lợi ích

1. **Giảm nhập liệu thủ công.** 99,4% nhiệm vụ (3.270/3.291) được đưa vào tự động từ eOffice.
2. **Nắm tình hình theo thời gian thực.** Lãnh đạo biết ngay văn bản nào sắp đến hạn, đã quá hạn, đang dừng ở khâu nào và ai đang giữ, không cần tổng hợp thủ công.
3. **Phát hiện điểm nghẽn.** Hệ thống chỉ ra văn bản dừng lâu ở cấp phòng mà chưa giao cho chuyên viên. Đây là thông tin trước nay khó theo dõi.
4. **Đánh giá KPI khách quan, thống nhất.** Điểm được tính theo một quy tắc chung cho mọi người, từ dữ liệu xử lý thực tế. Bảng điểm Phụ lục 4 được lập tự động.
5. **Minh bạch và có căn cứ.** Mỗi lần giao việc, duyệt, trả lại, khiếu nại hay điều chỉnh điểm đều có người thực hiện, thời điểm và lý do.
6. **Không thay đổi cách làm việc trên eOffice.** Cán bộ vẫn xử lý văn bản như hiện nay; eWork bổ sung lớp theo dõi và đánh giá.

## 4. Số liệu vận hành thực tế tại Xã Thiện Tân

### 4.1. Quy mô sử dụng

| Chỉ tiêu | Số liệu |
|---|---:|
| Tài khoản người dùng | 71 (6 Lãnh đạo xã, 2 Chánh Văn phòng, 18 Lãnh đạo phòng, 45 Chuyên viên) |
| Phòng ban, đơn vị | 11 |
| Nhiệm vụ (văn bản đến có hạn xử lý) đã theo dõi | 3.291 |
| Sản phẩm (văn bản đi) đã ghi nhận | 702 |
| Văn bản được cập nhật trong 7 ngày gần nhất | 399 (20–113 văn bản/ngày) |

### 4.2. Khối lượng nhiệm vụ theo tháng

| Tháng | Nhiệm vụ | Số cán bộ có nhiệm vụ |
|---|---:|---:|
| 8/2026 | 166 | 13 |
| 9/2026 | 384 | 34 |
| 10/2026 | 1.467 | 40 |
| 11/2026 | 1.774 | 35 |
| 12/2026 (đến 02/12) | 150 | 20 |

Từ tháng 10/2026, số nhiệm vụ đưa vào hệ thống tăng gần 4 lần so với tháng 9. Điều này cho thấy việc sử dụng đã mở rộng ra hầu hết các phòng.

### 4.3. Nhiệm vụ theo đơn vị

| Đơn vị | Nhiệm vụ |
|---|---:|
| Phòng Văn hóa – Xã hội | 1.040 |
| Phòng Kinh tế | 907 |
| Văn phòng HĐND và UBND | 750 |
| Trạm Y tế xã | 432 |
| Lãnh đạo HĐND và UBND | 51 |
| Trung tâm Dịch vụ công ích | 44 |
| Ban Văn hóa – Xã hội | 36 |
| Trung tâm Phục vụ hành chính công | 30 |

### 4.4. Theo dõi hạn xử lý và điểm nghẽn

Số liệu ở mục này tính theo luồng chuyển văn bản trên eOffice cập nhật đến **24/10/2026**.

- Hệ thống đã ghi nhận **487 nhiệm vụ hoàn thành**: 155 đúng hạn, 332 trễ hạn.
- Hệ thống phát hiện **301 văn bản đang dừng tại cấp Lãnh đạo phòng** quá thời hạn giao việc mà chưa chuyển cho chuyên viên, thời gian giữ trung bình khoảng 53 ngày, thuộc 7 đơn vị. Đây là danh sách cụ thể để lãnh đạo xã đôn đốc.
- Tổng số ngày làm việc trễ hạn của các nhiệm vụ đã hoàn thành: 98 ngày (tháng 8), 63 ngày (tháng 9), 315 ngày (tháng 10). Số ngày trễ này được trừ trực tiếp vào điểm KPI.

### 4.5. Ghi nhận kết quả và đánh giá

| Chỉ tiêu | Số liệu |
|---|---:|
| Văn bản đi có điểm ghi nhận | 452 (tổng 657,8 điểm) |
| Nhiệm vụ đã có điểm (từ eOffice, chấm trực tiếp, nhập bảng điểm) | 150 |
| Kết quả nhiệm vụ được duyệt qua luồng duyệt | 5 |
| Công việc khai báo trong lịch công việc | 12 |
| Thông báo đã gửi tới cán bộ | 835 |
| Báo cáo kinh tế – xã hội đã trích xuất | 6 (26 chỉ tiêu đã xác nhận) |

## 5. Đánh giá chung và bước tiếp theo

Sau hơn 4 tháng, hệ thống đã vận hành ổn định ở khâu quan trọng nhất là **tự động tiếp nhận và theo dõi văn bản**. Văn bản được đưa vào hằng ngày; từ tháng 10/2026, khối lượng đạt trên 1.400 nhiệm vụ mỗi tháng. Hệ thống cũng đã chỉ ra được các điểm chậm trong xử lý và giao việc mà trước đây khó nắm bắt.

Các chức năng đánh giá mới được sử dụng ở mức thử nghiệm: chấm điểm, duyệt kết quả, lịch công việc và đánh giá lãnh đạo phòng. Để KPI tháng phản ánh đầy đủ kết quả công tác, đề xuất:

1. **Cập nhật lại trạng thái xử lý** cho các văn bản từ 24/10/2026 đến nay, để số liệu hoàn thành và quá hạn tháng 11–12 chính xác.
2. **Thống nhất cách ghi điểm** cho từng nhiệm vụ (ghi trên eOffice hoặc chấm trực tiếp trên eWork) và giao đầu mối phụ trách tại mỗi phòng.
3. **Đưa báo cáo chậm giao việc và báo cáo quá hạn vào giao ban định kỳ** của UBND xã.
4. **Tập huấn bổ sung** cho Lãnh đạo phòng và chuyên viên về nộp, duyệt kết quả và lịch công việc.
5. **Mở rộng** sang các xã, phường khác sau khi hoàn tất đánh giá tại Xã Thiện Tân.

---

*Số liệu lấy trực tiếp từ cơ sở dữ liệu hệ thống ngày 02/12/2026. Số liệu KPI, hạn xử lý và chậm giao việc được tính bằng chính chức năng báo cáo của hệ thống.*
