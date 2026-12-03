# Báo cáo năng lực hệ thống eWork / SCMager

> **Ngày:** 2026-12-02
> **Căn cứ:** mã nguồn tại commit `219a51d` (25/11/2026). Chi tiết kỹ thuật đầy đủ xem `exports/SCMAGER_SPEC.md`.

---

## 1. Tóm tắt

eWork / SCMager đã chạy được toàn bộ vòng quản lý công việc và chấm điểm KPI cho UBND cấp xã: lấy văn bản từ eOffice Lạng Sơn, giao và theo dõi người xử lý, nhận kết quả, chấm điểm tháng và xuất bảng điểm PL4.

| Nhóm chức năng | Hệ thống đã hỗ trợ |
|---|---|
| Người dùng và phân quyền | Đăng nhập, 5 vai trò, phạm vi dữ liệu theo tổ chức và phòng ban |
| Văn bản đến (nhiệm vụ) | Tự lấy từ eOffice, theo dõi hạn và người xử lý, loại bỏ nhiệm vụ, hoàn thành thủ công |
| Văn bản đi (sản phẩm) | Nộp sản phẩm làm kết quả cho nhiệm vụ, có luồng duyệt nhiều cấp |
| Lịch công việc | Khai báo và giao việc ngoài văn bản, duyệt, nộp và xác nhận kết quả |
| KPI và hiệu suất | Tính điểm tháng, nhập/xuất bảng điểm PL4, khiếu nại điểm, đánh giá lãnh đạo phòng |
| Báo cáo và điều hành | Báo cáo quá hạn, giao việc muộn, dashboard, báo cáo KT-XH cấp xã |
| Trợ lý AI | Tạo khai báo công việc qua hội thoại; trích xuất chỉ tiêu từ báo cáo |
| Vận hành | Chrome extension, cron đồng bộ, thông báo realtime, nhật ký, quản trị |

## 2. Người dùng, vai trò và phân quyền

Hệ thống phân quyền theo 5 vai trò và theo tổ chức (mỗi xã là một tổ chức), nên mỗi người chỉ thấy và thao tác trên dữ liệu thuộc phạm vi của mình.

| Vai trò | Phạm vi dữ liệu | Quyền chính |
|---|---|---|
| Quản trị hệ thống (ADMIN) | Toàn hệ thống (admin nền tảng) hoặc tổ chức mình | Quản lý tổ chức, connector, ingest cron, cấu hình, phiên bản extension |
| Chánh văn phòng | Toàn tổ chức | Quản lý mọi user (trừ ADMIN) và phòng ban; duyệt kết quả, loại bỏ nhiệm vụ, chấm điểm lãnh đạo phòng |
| Lãnh đạo UBND xã | Toàn tổ chức | Như Chánh văn phòng, trừ quản lý phòng ban |
| Lãnh đạo phòng | Phòng mình | Quản lý chuyên viên trong phòng, giao việc, duyệt kết quả và khai báo của phòng |
| Chuyên viên | Việc của mình | Nộp sản phẩm, khai báo công việc, đề nghị loại bỏ, khiếu nại điểm; tự đổi họ tên và mật khẩu |

- **Đăng nhập** bằng tên đăng nhập hoặc email và mật khẩu; phiên 1 ngày, hoặc 14 ngày khi chọn "Ghi nhớ". Phiên dùng cookie bảo mật, chạy được cả trong Side Panel của extension.
- **Mật khẩu** băm PBKDF2-SHA512 (120.000 vòng); tự đổi phải nhập mật khẩu cũ; mọi lần đổi được ghi nhật ký.
- **Quản lý người dùng:** tạo, sửa, khoá (ACTIVE / INACTIVE / SUSPENDED), xoá, đổi mật khẩu theo phạm vi vai trò. Tài khoản quản trị hệ thống không xoá, khoá hay đổi tên được.
- **Tổ chức và phòng ban:** khai báo tổ chức (huyện, xã, phòng...), phòng ban có trưởng phòng và đánh dấu Văn phòng.

## 3. Văn bản đến (nhiệm vụ)

Văn bản đến có hạn xử lý trên eOffice tự động trở thành nhiệm vụ trong eWork, có người xử lý chính, hạn và trạng thái hoàn thành được cập nhật theo luồng chuyển trên eOffice.

- **Tiếp nhận:** extension đẩy văn bản lên khi chuyên viên mở eOffice; lãnh đạo có thể lấy thêm một văn bản theo số ký hiệu, hoặc tạo nhiệm vụ thủ công (số `N/VBN` tự sinh). Văn bản không có hạn xử lý được bỏ qua.
- **Đọc điểm từ eOffice:** điểm và số lần làm lại ghi trong ý kiến tracklog (dạng `[P=0.8,R=1,GV]`) được đọc tự động và giữ lại qua các lần đồng bộ.
- **Đồng bộ trạng thái:** mỗi 15 phút, hệ thống đọc tracklog để biết văn bản đang chờ, đang xử lý, đã tạo phúc đáp hay đã hoàn thành (chuyển văn thư).
- **Người xử lý chính:** tự xác định theo người nộp kết quả, rồi chuyên viên đầu tiên trong luồng chuyển, rồi phân công; lãnh đạo giao lại được.
- **Theo dõi hạn:** mỗi nhiệm vụ có trạng thái hạn (đúng hạn, trễ, còn hạn, quá hạn) và điểm nghẽn (Chánh VP giữ, Trưởng phòng giữ, chuyên viên đang làm).
- **Loại bỏ nhiệm vụ** (mới, 25/11/2026): lãnh đạo bấm Loại bỏ để đưa nhiệm vụ ra khỏi KPI ngay, bắt buộc ghi lý do; chuyên viên bấm thì gửi đề nghị để lãnh đạo xác nhận hoặc từ chối. Nhiệm vụ đã bỏ nằm ở trang riêng **Nhiệm vụ đã bỏ** và khôi phục được.
- **Hoàn thành thủ công:** lãnh đạo đánh dấu hoàn thành không cần chờ eOffice, nhập ngày hoàn thành, điểm và số lần làm lại; hoàn tác được.
- **Danh sách và tra cứu:** lọc theo phòng, người làm, trạng thái hạn, chờ chấm điểm, khiếu nại, khoảng ngày; mở chi tiết kèm lịch sử xử lý và kết quả đã nộp.

## 4. Văn bản đi (sản phẩm) và kết quả nhiệm vụ

Chuyên viên nộp văn bản đi làm kết quả cho nhiệm vụ; khi kết quả được duyệt, nhiệm vụ tự chuyển hoàn thành và điểm được ghi nhận.

- **Sản phẩm:** lấy từ eOffice qua extension, hoặc tạo thủ công (ngày tạo, đơn vị soạn, phòng, người làm, điểm). Sản phẩm ghi số ký hiệu văn bản đến liên quan thì tự gắn vào nhiệm vụ đó.
- **Đối soát tự động với eOffice:** cron xác định người làm theo người soạn, nhận điểm do lãnh đạo ghi trên eOffice, tự gắn sản phẩm với nhiệm vụ nguồn và gỡ liên kết khi quan hệ bị gỡ trên eOffice.
- **Liên kết kết quả có luồng duyệt:** nộp, chuyển tiếp lên cấp trên, duyệt, hoặc trả lại kèm ghi chú để nộp lại. Mỗi sản phẩm chỉ gắn với một nhiệm vụ; số lần trả lại được cộng vào số lần làm lại.

| Người nộp | Người duyệt |
|---|---|
| Chánh văn phòng, Lãnh đạo xã | Tự duyệt ngay |
| Lãnh đạo phòng | Chánh văn phòng hoặc Lãnh đạo xã |
| Chuyên viên | Mở cho cấp trên: bất kỳ Chánh VP / Lãnh đạo xã, hoặc Trưởng phòng của người làm |

## 5. Lịch công việc (khai báo công việc)

Công việc không đến từ văn bản vẫn được ghi nhận và tính điểm: chuyên viên tự khai báo hoặc cấp trên giao, qua luồng duyệt rồi nộp và xác nhận kết quả.

1. **Khai báo:** tiêu đề, mô tả, giờ bắt đầu – kết thúc, điểm tự khai; tạo cùng lúc cho 1–50 người hoặc 1–50 dòng. Hệ thống chặn trùng giờ và vượt 480 phút/ngày.
2. **Giao việc:** lãnh đạo giao cho cấp dưới (Trưởng phòng chỉ trong phòng mình); việc được giao đã duyệt sẵn, người nhận được thông báo.
3. **Duyệt:** gửi duyệt, duyệt (có thể sửa nội dung), trả lại kèm ghi chú, chuyển tiếp lên cấp trên. Chánh VP và Lãnh đạo xã tự duyệt.
4. **Nộp và xác nhận kết quả:** người làm nộp mô tả kết quả; người duyệt xác nhận hoàn thành hoặc trả lại (tăng số lần làm lại).
5. **Điều chỉnh điểm:** người làm đề nghị đổi điểm và số lần làm lại; cấp trên duyệt, từ chối hoặc chuyển tiếp.

Khai báo gắn với một nhiệm vụ sẽ hoàn thành luôn nhiệm vụ đó khi được xác nhận. Mọi thay đổi có khoá phiên bản chống ghi đè, ghi nhật ký và cập nhật realtime cho người liên quan.

## 6. KPI và hiệu suất

Hệ thống tự tính điểm KPI tháng cho từng người từ nhiệm vụ, khai báo công việc và sản phẩm, trừ 25% điểm gốc cho mỗi lần làm lại và mỗi ngày làm việc trễ.

```
Điểm thực nhận = max(0, P × (1 − 0,25 × (R + L)))
```

P là điểm gốc, R là số lần làm lại, L là số ngày làm việc trễ (bỏ thứ Bảy, Chủ nhật). R + L từ 4 trở lên thì được 0 điểm.

- **Trang Hiệu suất:** điểm đã đạt, điểm đang chờ, điểm dự kiến; số việc hoàn thành, đang làm, quá hạn, cần xem xét. Trưởng phòng thấy tổng của cả phòng.
- **Nhập bảng điểm PL4 (Excel):** kiểm tra đúng mẫu, xem trước từng dòng sẽ tạo hay cập nhật, một lỗi là từ chối cả file; dòng khớp số ký hiệu được gắn vào nhiệm vụ có sẵn.
- **Xuất bảng điểm PL4:** theo người và khoảng ngày, đúng mẫu PL4 kèm công thức, mục "Công việc cần xem xét" và điểm đánh giá lãnh đạo; tải được mẫu trống.
- **Khiếu nại điểm:** người xử lý đề nghị đổi điểm hoặc số lần làm lại kèm lý do; lãnh đạo chấp nhận hoặc từ chối, mọi thay đổi ghi vào nhật ký văn bản.
- **Đánh giá lãnh đạo phòng:** Chánh VP / Lãnh đạo xã chấm 3 tiêu chí mỗi tháng (kết quả lĩnh vực, tổ chức thực hiện, đoàn kết), đưa vào bảng PL4.
- **Nhắc chấm điểm:** mỗi ngày một lần, lãnh đạo nhận thông báo các văn bản đã xong mà chưa có điểm.

## 7. Báo cáo, điều hành và trợ lý AI

Lãnh đạo có sẵn báo cáo quá hạn, báo cáo giao việc muộn, dashboard điều hành và báo cáo KT-XH cấp xã; báo cáo quá hạn và giao việc muộn xuất được ra Excel.

| Chức năng | Hệ thống làm được | Ai dùng |
|---|---|---|
| Báo cáo hạn xử lý | Liệt kê văn bản quá hạn / hoàn thành trễ, số ngày quá hạn, tổng hợp theo phòng và theo người; xuất Excel | Mọi vai trò trừ chuyên viên |
| Báo cáo giao việc muộn | Văn bản Trưởng phòng đang giữ quá 24 / 48 giờ mà chưa giao chuyên viên; tổng hợp theo phòng và lãnh đạo; xuất Excel | Mọi vai trò trừ chuyên viên |
| Dashboard điều hành | Số khai báo theo trạng thái, văn bản đang xử lý / quá hạn / chưa giao, việc sắp đến hạn, khối lượng việc từng người | Mọi người |
| Báo cáo KT-XH cấp xã | Tải báo cáo PDF / Word, AI trích 19 chỉ tiêu chuẩn, xác nhận rồi lưu; nhập chỉ tiêu tay; lấy số hồ sơ từ eWork; màn hình IOC theo lĩnh vực | Mọi người |
| Trợ lý AI giao việc | Trò chuyện để hỏi về nhân sự, lịch, văn bản, hoặc tạo khai báo công việc; AI đưa bản nháp, người dùng gõ "xác nhận" là tạo việc | Mọi người |

Các tính năng AI gọi máy chủ LLM chuẩn OpenAI cấu hình qua biến môi trường (mặc định là máy chủ nội bộ).

## 8. Thu thập dữ liệu, thông báo và vận hành

Dữ liệu vào hệ thống tự động qua Chrome extension và cron đồng bộ; người dùng nhận thông báo realtime và mọi thao tác quan trọng đều có nhật ký.

- **Chrome extension (Side Panel trên eOffice):** gửi văn bản đến / đi lên eWork bằng chữ ký HMAC, chống gửi lặp; Side Panel hiển thị danh sách việc của người dùng ngay trong eOffice. Admin đặt được phiên bản extension hiện hành.
- **Cron đồng bộ:** mỗi 15 phút (có giãn ngẫu nhiên), tự đăng nhập lại eOffice khi hết phiên, thử lại theo backoff; admin bật / tắt / chạy ngay và xem log trên trang Ingest cron.
- **Connector và worker:** khung hàng đợi ingest có lịch 08:00–19:00, thử lại, dead-letter, tài khoản mã hoá AES-256-GCM (phần chuyển đổi dữ liệu chưa hoàn thiện, xem mục 9).
- **Thông báo realtime:** chuông thông báo cập nhật tức thì cho giao việc, gửi / duyệt / trả lại khai báo và kết quả, điều chỉnh điểm, loại bỏ / khôi phục nhiệm vụ, nhắc chấm điểm.
- **Nhật ký (audit log):** ghi khai báo công việc, liên kết kết quả, đổi mật khẩu và thao tác quản trị; mỗi văn bản còn có nhật ký quyết định riêng.
- **Quản trị:** người dùng, tổ chức, phòng ban, cấu hình hệ thống, chính sách riêng tư công khai.
- **Hạ tầng:** Docker Compose (MongoDB replica set, API, worker, web), nginx với HTTPS và WebSocket, health check `/livez`, `/readyz`.

## 9. Giới hạn hiện tại

Các luồng nghiệp vụ chính đã chạy; những điểm dưới đây chưa hoàn thiện hoặc cần lưu ý khi triển khai rộng.

- KPI chưa trừ ngày nghỉ lễ khi tính số ngày trễ (chỉ bỏ thứ Bảy, Chủ nhật).
- Chấm công theo ngày (Timesheet) mới có API, chưa có trang web.
- Worker connector chưa ghi văn bản; việc lấy văn bản mới vẫn dựa vào extension.
- Báo cáo KT-XH còn viết cứng kỳ báo cáo (Năm 2026, Tháng 9/2026) và tên xã; chưa phân quyền theo vai trò và tổ chức.
- Dashboard: số "quá hạn / sắp đến hạn" vẫn đếm cả việc đã hoàn thành.
- Bảo mật cần siết trước khi mở rộng: CORS đang mở mọi nguồn, khoá extension và API key LLM có giá trị mặc định viết cứng, chống gửi lặp chỉ lưu trong một tiến trình.

Chi tiết kỹ thuật đầy đủ nằm trong `exports/SCMAGER_SPEC.md` (mục 18).
