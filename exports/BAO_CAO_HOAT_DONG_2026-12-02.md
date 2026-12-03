# Báo cáo hoạt động eWork / SCMager — Xã Thiện Tân

> **Số liệu tại:** 02/12/2026, chỉ gồm dữ liệu của Xã Thiện Tân, lấy trực tiếp từ cơ sở dữ liệu đang chạy (`sc-mongodb`).
> **Cách tính:** số KPI, hạn xử lý và giao việc muộn được tính bằng chính các service của hệ thống (trang Hiệu suất, báo cáo hạn xử lý, báo cáo giao việc muộn) dưới quyền Chánh văn phòng của xã, nên khớp với số trên giao diện. Các số còn lại là đếm trực tiếp trong cơ sở dữ liệu, lọc theo tổ chức Xã Thiện Tân hoặc theo người dùng thuộc xã. Chỉ đọc, không ghi gì vào hệ thống.

---

## 1. Tóm tắt

Xã Thiện Tân dùng hệ thống từ cuối tháng 7/2026, với **71 tài khoản**, **3.291 nhiệm vụ** (văn bản đến) và **702 sản phẩm** (văn bản đi). Extension vẫn đưa dữ liệu lên hằng ngày: 399 văn bản được cập nhật trong 7 ngày qua.

Có ba điểm cần xử lý ngay:

1. **Đồng bộ trạng thái eOffice đang tắt.** `.env` đặt `EXTENSION_STATUS_SYNC_ENABLED=false`; lần đồng bộ cuối là **24/10/2026**, còn **1.604 văn bản** chưa từng được đồng bộ tracklog. Vì vậy tháng 11 và 12 ghi nhận 0 nhiệm vụ hoàn thành, và số quá hạn bị thổi phồng.
2. **Gần như chưa chấm điểm.** Chỉ 116 nhiệm vụ có điểm từ eOffice, 43 có điểm chấm tay và 12 có điểm nhập từ bảng PL4. Tổng điểm KPI đã đạt của cả xã là 95,75 (tháng 8), 12,25 (tháng 9), 1,6 (tháng 10).
3. **Các luồng duyệt trong hệ thống ít được dùng:** 5 liên kết kết quả (lần cuối 25/8), 12 khai báo công việc, 0 đánh giá lãnh đạo phòng.

## 2. Người dùng và phòng ban

| Vai trò | Tài khoản |
|---|---:|
| Lãnh đạo UBND xã | 6 |
| Chánh văn phòng | 2 |
| Lãnh đạo phòng | 18 |
| Chuyên viên | 45 |
| **Tổng** | **71** |

- Tất cả 71 tài khoản đang ACTIVE, thuộc 11 phòng ban. Hệ thống không lưu thời điểm đăng nhập, nên không đo được số người thực sự dùng.
- Số người có nhiệm vụ trong tháng: 13 (tháng 8), 34 (tháng 9), 40 (tháng 10), 35 (tháng 11), 20 (tháng 12 tính đến nay).

## 3. Văn bản đến (nhiệm vụ)

**Nguồn tiếp nhận:** 3.270 qua extension, 8 lấy theo số ký hiệu, 1 tạo thủ công, 12 không ghi nguồn (dữ liệu cũ). Tổng 3.291 nhiệm vụ.

**Nhiệm vụ tính vào từng tháng** (theo hạn xử lý, hoặc theo ngày hoàn thành nếu đã xong), số từ trang Hiệu suất:

| Tháng | Nhiệm vụ | Hoàn thành | Đang làm | Quá hạn | Điểm đã đạt | Điểm đang chờ | Ngày trễ |
|---|---:|---:|---:|---:|---:|---:|---:|
| 08/2026 | 166 | 44 | 122 | 18 | 95,75 | 267,3 | 98 |
| 09/2026 | 384 | 45 | 339 | 234 | 12,25 | 158,6 | 63 |
| 10/2026 | 1.467 | 164 | 1.303 | 1.108 | 1,6 | 191,9 | 315 |
| 11/2026 | 1.774 | 0 | 1.774 | 1.537 | 0 | 198,1 | 0 |
| 12/2026 (đến 02/12) | 150 | 0 | 150 | 87 | 0 | 15,3 | 0 |

Số nhiệm vụ tăng mạnh từ tháng 10 (gấp gần 4 lần tháng 9), cho thấy extension đã được dùng rộng hơn. Số hoàn thành tháng 11–12 bằng 0 là do đồng bộ trạng thái đã tắt từ 24/10, không phải vì không có việc nào xong.

**Tình trạng hạn của toàn bộ 3.290 nhiệm vụ** (báo cáo hạn xử lý; 1 nhiệm vụ đã loại bỏ không tính):

| Tình trạng | Số nhiệm vụ | Tỉ lệ |
|---|---:|---:|
| Quá hạn, chưa xong | 2.762 | 84,0% |
| Hoàn thành trễ hạn | 332 | 10,1% |
| Hoàn thành đúng hạn | 155 | 4,7% |
| Còn hạn | 41 | 1,2% |

Trong số nhiệm vụ quá hạn chưa xong, trung vị là 29 ngày quá hạn, lâu nhất 133 ngày; 1.330 nhiệm vụ quá hạn trên 30 ngày.

**Theo phòng ban:**

| Phòng ban | Nhiệm vụ | Quá hạn chưa xong | Xong trễ | Sắp đến hạn |
|---|---:|---:|---:|---:|
| Phòng Văn hóa – Xã hội | 1.040 | 945 | 52 | 8 |
| Phòng Kinh tế | 907 | 675 | 154 | 15 |
| Văn phòng HĐND và UBND | 750 | 613 | 78 | 14 |
| Trạm y tế xã | 432 | 397 | 30 | 1 |
| Lãnh đạo HĐND và UBND | 51 | 49 | 0 | 2 |
| Trung tâm Dịch vụ công ích | 44 | 26 | 11 | 1 |
| Ban Văn hóa - Xã hội | 36 | 29 | 5 | 0 |
| Trung tâm Phục vụ hành chính công | 30 | 28 | 2 | 0 |

**Theo dõi luồng xử lý:**

- 1.381 nhiệm vụ có tracklog; 983 nhiệm vụ đã xác định được người xử lý chính từ luồng chuyển; mọi nhiệm vụ đều có người được giao.
- Trạng thái đồng bộ: 259 hoàn thành, 1.073 đang xử lý, 1.915 chờ phúc đáp, 44 đã tạo phúc đáp.
- **Giao việc muộn:** 301 văn bản đang nằm ở Trưởng phòng quá hạn SLA mà chưa giao chuyên viên (297 trong số đó đã quá hạn xử lý), thời gian giữ trung bình 1.274 giờ (khoảng 53 ngày), trải trên 7 phòng. Nhiều nhất: Phòng Văn hóa – Xã hội 143, Phòng Kinh tế 76, Trạm y tế 51. Số này tính từ dữ liệu tracklog đến 24/10.

**Các nghiệp vụ trên nhiệm vụ:**

| Nghiệp vụ | Số lượng |
|---|---:|
| Loại bỏ nhiệm vụ (tính năng mới 25/11) | 1 |
| Khiếu nại điểm đang chờ quyết định | 2 |
| Hoàn thành bằng kết quả được duyệt | 6 |
| Hoàn thành thủ công | 0 |
| Có điểm ghi trên eOffice | 116 (tổng 364,2 điểm, trung bình 3,14) |
| Có điểm chấm tay | 43 |
| Có điểm nhập từ bảng PL4 (cùng ngày 29/7/2026) | 12 (tổng 17,3 điểm) |

## 4. Văn bản đi (sản phẩm)

Có 702 sản phẩm (699 văn bản đi, 3 văn bản đi C2): 692 qua extension, 7 tạo thủ công, 3 không ghi nguồn. 452 sản phẩm có điểm, tổng 657,8 điểm.

| Phân loại sản phẩm | Số lượng |
|---|---:|
| Chờ xác định nhiệm vụ nguồn, đã khớp người làm | 466 |
| Chờ xác định nhiệm vụ nguồn, chưa khớp người làm | 28 |
| Sản phẩm đứng riêng, điểm chờ duyệt | 169 |
| Sản phẩm đứng riêng, điểm đã duyệt | 10 |
| Đã liên kết làm kết quả nhiệm vụ | 4 |
| Chưa phân loại | 25 |

Liên kết kết quả: 5 liên kết, cả 5 đã duyệt, phát sinh trong khoảng 30/7–25/8/2026. Từ cuối tháng 8 không có liên kết mới. 494 sản phẩm vẫn đang chờ gắn với nhiệm vụ nguồn.

## 5. Lịch công việc, KPI và đánh giá

- **Khai báo công việc:** 12 (27/7–20/11/2026): 6 đã duyệt (2 do lãnh đạo giao), 4 nháp, 2 đã huỷ. Chưa có khai báo nào hoàn thành.
- **Đánh giá lãnh đạo phòng:** 0 lượt.
- **Bảng điểm PL4:** chỉ một lần nhập ngày 29/7/2026, 12 nhiệm vụ có điểm từ bảng.
- **Chấm công theo ngày:** 0 (chưa có trang web).

## 6. Báo cáo KT-XH, trợ lý AI và thông báo

- **Báo cáo KT-XH cấp xã:** 6 báo cáo đã xử lý xong (5 Đảng uỷ, 1 UBND), tải lên ngày 28–29/9/2026; 26 chỉ tiêu đã xác nhận.
- **Trợ lý AI giao việc:** 7 phiên hội thoại, 25 tin nhắn, từ 17/7 đến 17/9/2026. Không có hoạt động từ sau 17/9.
- **Thông báo gửi tới người dùng của xã:** 835 thông báo, 124 đã đọc (15%); 243 phát sinh trong 30 ngày qua.

| Loại thông báo | Số lượng |
|---|---:|
| Nhắc văn bản chờ chấm điểm | 582 |
| Đề nghị điều chỉnh điểm khai báo | 198 |
| Gửi duyệt khai báo | 32 |
| Nộp kết quả nhiệm vụ | 8 |
| Duyệt khai báo | 5 |
| Duyệt điều chỉnh điểm | 5 |
| Khác | 5 |

- **Nhật ký:** 71 bản ghi gắn với xã: 10 tạo khai báo công việc, 12 duyệt liên kết kết quả (6 tự động), 24 thao tác connector, còn lại là sửa lịch, gửi/duyệt khai báo và quản lý người dùng.

## 7. Thu thập dữ liệu và vận hành

- **Chrome extension:** dữ liệu được đẩy lên đều đặn: trong 7 ngày gần nhất mỗi ngày có 20–113 văn bản được cập nhật (cao nhất 113 ngày 01/12).
- **Đồng bộ trạng thái eOffice:** đang tắt (`EXTENSION_STATUS_SYNC_ENABLED=false`). Lần đồng bộ cuối 24/10/2026; 1.604 văn bản chưa đồng bộ.
- **Connector ingest của xã:** đang DISABLED. Chỉ chạy thử 21–27/7/2026: 1.404 lượt chạy, 468 job, cả 468 vào dead-letter. Đúng với hiện trạng worker chưa ghi văn bản.

## 8. Đánh giá và đề xuất

| # | Vấn đề | Ảnh hưởng | Đề xuất |
|---|---|---|---|
| 1 | Đồng bộ trạng thái tắt từ 24/10 | Không ghi nhận hoàn thành tháng 11–12; 84% nhiệm vụ hiện là quá hạn; báo cáo giao việc muộn dùng dữ liệu cũ | Bật lại `EXTENSION_STATUS_SYNC_ENABLED`, theo dõi 1.604 văn bản tồn đọng được đồng bộ hết |
| 2 | Hầu như chưa chấm điểm | KPI tháng gần bằng 0; 582 lượt nhắc chờ chấm điểm không được xử lý | Thống nhất cách chấm (token `[P=,R=]` trên eOffice hoặc chấm trong eWork); giao người phụ trách |
| 3 | 494 sản phẩm chưa gắn nhiệm vụ | Không tính được kết quả cho nhiệm vụ nguồn | Kiểm tra đối soát văn bản đi (phụ thuộc mục 1) |
| 4 | Lãnh đạo phòng giữ văn bản lâu | 301 văn bản chưa giao, trung bình 53 ngày | Dùng báo cáo giao việc muộn trong giao ban sau khi đã đồng bộ lại |
| 5 | Luồng duyệt và khai báo ít dùng; 15% thông báo được đọc | Dữ liệu KPI ngoài văn bản rất mỏng | Hướng dẫn lại người dùng; xem xét giảm thông báo nhắc lặp |

## Ghi chú về số liệu

- Mọi số liệu KPI và hạn xử lý phản ánh trạng thái tracklog đến 24/10/2026. Sau khi bật lại đồng bộ, số hoàn thành sẽ tăng và số quá hạn sẽ giảm.
- "Ngày trễ" là tổng số ngày làm việc trễ của các nhiệm vụ đã hoàn thành trong tháng.
- Điểm đã đạt và điểm đang chờ là tổng của cả xã theo trang Hiệu suất.
- `observedAt` là lần cuối extension thấy văn bản, không phải ngày tiếp nhận, nên báo cáo không dùng trường này để đếm văn bản mới theo tháng.
