# Chia chọn đơn hàng (Ahamove)

Công cụ chia chọn đơn: quét mã vận đơn → tra quận/huyện trong Google Sheet → đọc to vị trí kệ bằng giọng nói.

**Mở công cụ:** https://dtnam-oss.github.io/ahamove/

- Giao diện: trang tĩnh trên GitHub Pages (`web/`).
- Backend: Google Apps Script web app (`gas/`): `GET ?action=data` trả JSON tối giản (kèm `trang_thai`/`ket_qua` của `raw_data`, `back_log` và hàng hoàn ở sheet `return`); `GET ?action=trips|opentrips` / `POST {action:'trip'|'endTrip'}` đọc/lưu/kết thúc chuyến đi ở sheet `chuyen_di`; `GET ?action=pendingpu` đọc danh sách chờ lấy cho Đồng kiểm; `POST {action:'dongkiem'|'trahang'|'kiemkho'}` ghi sheet `data_dong_kiem` / `tra_hang` / `kiem_kho`.

Giao diện không chạy bên trong Apps Script vì iframe của Apps Script không cấp quyền `camera`, nên camera trực tiếp bị chặn (`NotAllowedError`).

## Luồng xử lý

1. User quét **Mã vận đơn** (vd `GYEGFF9C`) bằng súng barcode (PC/mobile) hoặc camera điện thoại (QR/barcode).
2. Tra cột `tracking_number` ở sheet `raw_data` (cột được tìm theo tên tiêu đề, thứ tự cột không quan trọng).
3. Nếu cột `status` = `NEED_RETURN_TO_PARTNER_ASAP` → đọc "Đơn đã huỷ" và dừng (danh sách trạng thái huỷ: `CANCELLED_STATUSES` trong `web/lookup.js`).
4. Ngược lại lấy `district`, so với cột `khu_vuc` ở sheet `config` (một ô có thể chứa nhiều quận, phân tách dấu phẩy).
5. Đọc to và hiển thị kết quả:

| Trường hợp | Giọng đọc |
|---|---|
| Đơn đã huỷ | "Đơn đã huỷ" |
| Có vị trí | `<ten_vi_tri>, <district>` — vd "Khu vực 2, Huyện Thanh Trì" |
| Quận chưa có trong config | "Chưa có vị trí, `<district>`" |
| Đơn không có quận | "Đơn chưa có quận huyện" |
| Mã không tồn tại | "Không tìm thấy đơn" |

Dữ liệu được tải về trình duyệt một lần (chỉ mã → quận + trạng thái, và config; không có tên/SĐT/địa chỉ), nên mỗi lần quét trả kết quả tức thì. Bấm **Tải lại** sau khi sửa sheet.

## Cách dùng

- Bấm **Bắt đầu ca** (bắt buộc để bật giọng nói trên iPhone).
- **Súng barcode:** ô nhập luôn giữ focus; súng gõ mã + Enter.
- **Camera:** bấm 📷. Nếu trình duyệt chặn camera trực tiếp, dùng nút **Chụp ảnh mã vận đơn**.
- So khớp không phân biệt hoa/thường, khoảng trắng, dấu tiếng Việt (`Hòa` = `Hoà`). Nếu QR chứa URL/chuỗi dài, mã vận đơn bên trong vẫn được nhận.

## Chế độ Chuyến đi

Thay cho chế độ Ghi sheet cũ (sheet `data_don` giữ nguyên, không còn được ghi).

**Tạo chuyến:** bấm **Chuyến đi** → **+ Tạo chuyến đi** → nhập **BKS** (4–15 ký tự: chữ, số, `-`, `.`, khoảng trắng) → quét từng đơn xếp lên xe → **Kết thúc chuyến**.

| Khi quét | Giọng đọc | Vào chuyến? |
|---|---|---|
| Đơn có trong `raw_data`, trạng thái khác `NEED_RETURN_TO_PARTNER_EOD` | "Có" | có |
| Trạng thái `NEED_RETURN_TO_PARTNER_EOD` | "Không, đơn trả đối tác" | không |
| Đã quét trong chuyến này | "Đã quét" | không |
| Đang nằm trong một chuyến **chưa kết thúc** (mọi ngày, mọi máy) | "Đã ở chuyến xe `<BKS>`" | không |
| Mã không có trong `raw_data` | "Không tìm thấy đơn" | không |

- Mỗi lần quét được kiểm tra ngay trên máy (dữ liệu đã tải + danh sách chuyến chưa kết thúc), không chờ mạng. Danh sách trạng thái bị từ chối: `TRIP_REFUSED_STATUSES` trong `web/lookup.js`.
- Chuyến đang quét được lưu trên máy (tải lại trang không mất). Chỉ khi bấm **Kết thúc** mới gửi cả chuyến lên một lần; lỗi mạng thì chuyến vẫn giữ, bấm Kết thúc lại.
- Khi lưu, server kiểm tra lại: đơn đã được máy khác đưa vào một chuyến chưa kết thúc thì cả chuyến chưa được lưu, các đơn đó bị bỏ khỏi chuyến và màn hình báo "Đã bỏ N đơn" → bấm Kết thúc lại.
- Sheet `chuyen_di` (tự tạo ở lần lưu đầu): mỗi đơn một dòng `ma_chuyen | bks | thoi_gian | tracking_number | ket_thuc | ban_kiem`, dạng text (sheet cũ 4 cột được tự thêm 2 tiêu đề mới, dữ liệu cũ giữ nguyên). Mã chuyến `CD<yyMMdd>-<số thứ tự trong ngày>`, vd `CD261113-01`; giờ Việt Nam.

**Danh sách chuyến:** ở màn hình Chuyến đi, chọn ngày (mặc định hôm nay) → các chuyến mới nhất trước, của mọi máy. Bấm **Xem đơn** để hiện danh sách mã (mỗi đơn một dòng) và **Copy** để dán sang ứng dụng khác. Điện thoại hiện dạng thẻ, màn hình rộng (≥ 640px) hiện dạng bảng.
- Tab lọc theo trạng thái (kèm số chuyến): **Tất cả** · **Đang chạy** (chưa kết thúc) · **Đã kết thúc** · **Thiếu đơn** (đã kết thúc nhưng còn đơn FAILED chưa quét). Lọc ngay trên danh sách của ngày đang chọn; tab đang chọn được giữ khi đổi ngày hoặc tải lại danh sách.
- Chuyến **Đang chạy** có đơn đang `FAILED` trong `raw_data` được viền đỏ và gắn nhãn đỏ **N FAILED**; **Xem đơn** liệt kê mã FAILED; dòng tổng hiện "N đơn FAILED cần xử lý". Trạng thái lấy từ `raw_data` đã tải trên máy — bấm **Tải lại** để cập nhật. Chuyến đã kết thúc không tính (đã bắn kiểm).

**Kết thúc chuyến (bắn kiểm):** trên mỗi chuyến **Đang chạy**, bấm **Kết thúc** → trang tải lại trạng thái mới nhất trong `raw_data` → hiện số đơn `FAILED` của chuyến (`0/N`) → quét lại từng đơn FAILED về kho:

| Khi quét | Giọng đọc |
|---|---|
| Đơn FAILED của chuyến, chưa quét | "Có" (đủ hết: "Có, đủ đơn"), bộ đếm tăng |
| Đơn FAILED đã quét | "Đã quét" |
| Đơn của chuyến nhưng không FAILED | "Không cần kiểm" |
| Đơn không thuộc chuyến | "Không thuộc chuyến" |

- Dưới ô kết quả có hai khung cập nhật sau mỗi lần quét: **Còn thiếu (y)** — mã đơn FAILED chưa quét, và **Đã quét (x)** — mã đơn FAILED đã quét lại (theo thứ tự trong chuyến).

- Bấm **Kết thúc chuyến** → xác nhận (còn thiếu thì hỏi "Còn thiếu N đơn FAILED chưa quét. Vẫn kết thúc?") → mọi dòng của chuyến được ghi `ket_thuc` (giờ kết thúc); đơn FAILED ghi `ban_kiem` = `Đã kiểm` hoặc `Thiếu`. Danh sách hiện "Đã kết thúc 21:00 · thiếu 1", **Xem đơn** liệt kê đơn thiếu.
- **Quay lại** giữ tiến độ trên máy; dòng chuyến hiện **Tiếp tục kiểm 1/2**.
- Chuyến đã kết thúc không còn giữ đơn: các đơn đó (vd đơn FAILED giao lại) được gán vào chuyến tiếp theo. Chuyến chưa kết thúc thì giữ đơn bất kể ngày tạo — nhớ kết thúc các chuyến cũ.
- Danh sách trạng thái cần bắn kiểm: `TRIP_CHECK_STATUSES` trong `web/lookup.js`.

Ai có URL API đều xem và tạo được chuyến (giống các chế độ khác: chỉ có mã vận đơn và BKS, không có thông tin khách).

## Chế độ Đồng kiểm

Bấm **Đồng kiểm** → trang tải danh sách chờ lấy (sheet `export_raw_pending_pu`) → chọn **Ngày nhận đơn** (mặc định hôm nay) và **Kho nhận** (Thuận Thành / Yên Phong) → **Bắt đầu quét** → quét đơn → **Kết thúc**.

- Danh sách chờ lấy nằm ở file khác (ID trong `PENDING_PU_SHEET_ID`, `gas/config.js`), chỉ đọc; chỉ `tracking_number` và `wh_pickup` được gửi về trang. Mỗi lần mở tab Đồng kiểm danh sách được tải lại.

| Khi quét | Giọng đọc |
|---|---|
| Có trong danh sách, đúng kho đang chọn | "Có", bộ đếm `đã quét/tổng đơn chờ lấy của kho` tăng |
| Có trong danh sách nhưng thuộc kho khác | "Không, kho `<kho của đơn>`" |
| Không có trong danh sách | "Không" |
| Đã quét trong lượt | "Đã quét" |
| Danh sách chưa tải được | "Chưa tải danh sách" (mở lại tab để tải lại) |

- Lượt đang quét được lưu trên máy. **Kết thúc** gửi cả lượt (chỉ đơn "Có") lên một lần, ghi sheet `data_dong_kiem` (tự tạo): mỗi đơn một dòng `ngay | kho | ma_don | thoi_gian`, dạng text. Cột được tìm theo tên tiêu đề — sheet tự tạo trước với thứ tự cột khác vẫn ghi đúng, cột thiếu được thêm vào cuối.
- Ghi xong, server gửi thông báo vào nhóm Telegram (bot `TELEGRAM_BOT_TOKEN`, nhóm `TELEGRAM_CHAT_ID` trong `gas/config.js`): dòng đầu `Đồng kiểm kho <kho> · ngày nhận <ngày>`, rồi `Đã lấy thành công N đơn:` và danh sách mã, mỗi mã một dòng, không đánh số. Lượt dài được tách thành nhiều tin (giới hạn 4096 ký tự của Telegram). Trả hàng và Kiểm kho không gửi.
- Gửi Telegram lỗi (bot chưa ở trong nhóm, mất mạng…) không làm hỏng lượt đã ghi: dòng báo sau khi ghi có thêm "Telegram lỗi: …"; gửi được thì "đã gửi Telegram". Để trống token hoặc chat id thì không gửi.

## Chế độ Trả hàng

Giống Đồng kiểm: bấm **Trả hàng** → chọn **Ngày trả** (mặc định hôm nay) và **Kho trả** (Thuận Thành / Yên Phong) → **Bắt đầu quét** → quét đơn → **Kết thúc**.

- Đơn hợp lệ: đúng **8 ký tự chữ/số liền nhau** (vd `GYE7WB4C`; mã toàn chữ như `GYEFAPQW` cũng hợp lệ), không tra danh sách nào. Khoảng trắng đầu/cuối được bỏ, chữ thường đổi thành hoa. Hợp lệ → "Có"; sai định dạng → "Không"; quét lại trong lượt → "Đã quét".
- Ghi sheet `tra_hang` (tự tạo): mỗi đơn một dòng `ngay_tra | kho_tra | tracking_number | thoi_gian`, cột tìm theo tên tiêu đề.
- Lượt Trả hàng và lượt Đồng kiểm được giữ riêng trên máy — đang dở lượt này vẫn chuyển sang chế độ kia được.

## Chế độ Backlog

Bấm **Backlog** rồi quét: tra mã trong sheet `back_log`, cột **"Còn lại (ngày), âm là quá hạn"**, và đọc to `<giá trị> ngày` (vd "1 ngày", "-2 ngày").

| Trường hợp | Màn hình | Giọng đọc |
|---|---|---|
| Còn hạn (≥ 0) | xanh, "Còn hạn" | "1 ngày" |
| Quá hạn (< 0) | đỏ, "Quá hạn" | "-2 ngày" |
| Ô số ngày trống | cam | "Chưa có số ngày còn lại" |
| Mã không có trong `back_log` | đỏ | "Không có trong backlog" |

`back_log` được tải cùng dữ liệu chia chọn (bấm **Tải lại** sau khi sửa sheet). Cột được tìm theo đúng tên tiêu đề — đổi tên cột thì thanh trạng thái báo "backlog lỗi", các chế độ khác vẫn chạy.

## Chế độ Hàng hoàn

Bấm **Hàng hoàn** rồi quét: tra mã ở cột `ma_don` của sheet `return`, đọc to `<kho>, <trang_thai>` (vd "Yên Phong, Phân loại", "Thuận Thành, Hoàn hàng"). Không ghi gì vào sheet.

| Trường hợp | Màn hình | Giọng đọc |
|---|---|---|
| Có trong `return` | xanh: kho (chữ lớn), trạng thái bên dưới | "Yên Phong, Phân loại" |
| Ô `kho` và `trang_thai` đều trống | cam | "Chưa có kho và trạng thái" |
| Mã không có trong `return` | đỏ | "Không có trong hàng hoàn" |

- Chỉ `ma_don`, `kho`, `trang_thai` được gửi về trang; cột `note` ở lại sheet. Mã trùng: dòng đầu tiên được dùng.
- `return` được tải cùng dữ liệu chia chọn (bấm **Tải lại** sau khi sửa sheet). Thiếu sheet hoặc thiếu cột thì thanh trạng thái báo "hàng hoàn lỗi", các chế độ khác vẫn chạy.

## Chế độ Kiểm kho

Bấm **Kiểm kho** → chọn **ngày kiểm kho** → **Bắt đầu quét**. Mỗi lần quét tra mã ở cột `tracking_number` của sheet `raw_data`, đọc to `<trang_thai>, <ket_qua>` (vd "Trả hàng, Quá hạn", "Đã nhận, Còn hạn") và thêm đơn vào phiên. **Kết thúc** ghi cả phiên một lần vào sheet `kiem_kho`; **Huỷ** bỏ phiên.

| Trường hợp | Màn hình | Giọng đọc |
|---|---|---|
| `ket_qua` = "Còn hạn" | xanh: trạng thái (chữ lớn), kết quả bên dưới | "Đã nhận, Còn hạn" |
| `ket_qua` = "Quá hạn" | đỏ, cùng bố cục | "Trả hàng, Quá hạn" |
| Một ô trống | ô trống hiện "Chưa có trạng thái" / "Chưa có kết quả" | chỉ đọc ô có giá trị |
| Cả hai ô trống | cam | "Chưa có trạng thái và kết quả" |
| Mã không có trong `raw_data` (đúng 8 chữ/số) | đỏ, vẫn thêm vào phiên | "Không tìm thấy đơn" |
| Mã sai định dạng | đỏ, không thêm | "Mã không hợp lệ" |
| Mã đã có trong phiên | cam, không thêm lần nữa | "Đã quét" |

- Sheet `kiem_kho` (tự tạo): mỗi đơn một dòng `ngay_kiem | ma_don | trang_thai | ket_qua`, dạng text. `trang_thai`/`ket_qua` được server đọc lại từ `raw_data` lúc ghi; đơn không có trong `raw_data` ghi `trang_thai` = "Không có trong raw_data", `ket_qua` trống. Cột tìm theo tên tiêu đề như Đồng kiểm.
- Phiên đang quét được lưu trên máy (tải lại trang không mất); ghi lỗi thì phiên vẫn giữ để bấm Kết thúc lại.
- `trang_thai`, `ket_qua` đi cùng dữ liệu chia chọn (bấm **Tải lại** sau khi sửa sheet). `raw_data` thiếu một trong hai cột thì thanh trạng thái báo "kiểm kho lỗi", các chế độ khác vẫn chạy.

## Chế độ Quét QR (gõ vào máy tính)

Điện thoại dùng như súng barcode cho máy tính Windows hoặc Mac: quét mã ở tab **Quét QR** → máy tính gõ mã vào chỗ con trỏ (ô Excel, Google Sheet, Notepad…) rồi Enter để xuống dòng. Không tra dữ liệu, không ghi Google Sheets qua Apps Script: mã được gõ nguyên văn.

- Máy tính chạy **pc-typer** (thư mục `pc-typer/`, tải sẵn dạng zip tại https://dtnam-oss.github.io/ahamove/pc-typer.zip — workflow đóng gói mỗi lần deploy). Hướng dẫn cho người dùng: `pc-typer/HUONG-DAN.txt`.
  - Windows 10/11 (`pc-typer/windows/`): PowerShell + .NET có sẵn, không cài gì; gõ bằng sự kiện phím Unicode nên Unikey không làm biến dạng mã. Không gõ được vào chương trình chạy quyền Administrator.
  - Mac (`pc-typer/mac/`): cần Node.js; chứng chỉ tạo bằng `openssl` có sẵn của macOS; gõ qua System Events (`osascript`), cần quyền Trợ năng cho Terminal. Gõ theo bàn phím đang chọn, nên khi quét phải tắt gõ tiếng Việt (như súng barcode). Chưa chạy thử trên máy Mac thật.
- pc-typer mở server HTTPS cổng 8443 trong mạng LAN (chứng chỉ tự ký và mã kết nối 8 ký tự tạo ở lần chạy đầu; chứng chỉ ghi Subject Alternative Name gồm `pc-typer` + các IP LAN và tự tạo lại khi IP đổi — thiếu SAN thì iPhone (iOS 13+) không cho bấm "truy cập trang web này"; Windows: kho chứng chỉ của user + `%LOCALAPPDATA%\pc-typer`, Mac: `~/Library/Application Support/pc-typer`). Hai bản dùng chung giao thức nên tab Quét QR không phân biệt máy. Cửa sổ pc-typer hiện địa chỉ `https://<IP>:8443/?key=<mã>`.
- Ghép nối: mở địa chỉ đó trên điện thoại (cùng Wi-Fi) → chấp nhận cảnh báo chứng chỉ → trang tự chuyển về app với `#pc=<IP:port>&key=<mã>`, lưu trên điện thoại và mở tab Quét QR. Chrome hỏi quyền "thiết bị trong mạng cục bộ" thì bấm Cho phép.
- Mỗi lần quét gửi `POST /type` (header `X-Key`); các mã được gửi lần lượt nên máy tính gõ đúng thứ tự quét. Không có mã kết nối thì máy khác trong mạng không gõ được gì; server chỉ gõ chữ in được (bỏ ký tự điều khiển), tối đa 200 ký tự.
- Gửi lỗi (pc-typer tắt, khác Wi-Fi, chứng chỉ chưa được chấp nhận): màn hình đỏ "Ghi thất bại", đọc "Ghi thất bại", kèm đường dẫn để chấp nhận lại chứng chỉ — quét lại mã đó.

## Chế độ Chia tuyến

Giống **Chia chọn** nhưng dùng zone thay cho khu vực: quét đơn → đọc to giá trị cột `zone` của đơn trong sheet `raw_data` (vd "Thịnh Liệt"), màn hình hiện thêm phường/xã · quận/huyện. Sửa zone trong sheet rồi bấm tải lại dữ liệu trên web là có ngay.

| Trường hợp | Giọng đọc |
|---|---|
| Đơn có zone | giá trị zone, vd "Hoàng Quốc Việt" |
| Ô zone của đơn đang trống | "Chưa có zone" |
| Sheet `raw_data` không có cột `zone` | "Chưa có dữ liệu zone" |
| Đơn huỷ / không có | "Đơn đã huỷ" / "Không tìm thấy đơn" |

## Chế độ Tuyến (chia tuyến theo phường/xã)

Bấm **Tuyến** để kiểm hàng lên xe theo tuyến:

1. **Chọn tuyến:** danh sách tuyến kèm số đơn hôm nay (đơn trong `raw_data`, không tính đơn huỷ) và các quận/huyện; bấm vào quận để xem từng phường/xã. Tick các tuyến cần xuất → **Bắt đầu quét**.
2. **Quét:** bộ đếm `đã quét/tổng` của các tuyến đã chọn. Đơn được xếp vào tuyến theo phường/xã trong địa chỉ (cột `dropoff`) tra trong sheet `config_tuyen`.

| Trường hợp | Màn hình | Giọng đọc |
|---|---|---|
| Đơn thuộc tuyến đã chọn | xanh, tăng bộ đếm | "Có" (đơn cuối: "Có, đủ đơn") |
| Đơn đã quét rồi | cam | "Đã quét" |
| Đơn thuộc tuyến khác | đỏ | "Không, Tuyến 5" |
| Xã của đơn chưa có tuyến | đỏ | "Không, đơn chưa có tuyến" → chạy `boSungTuyen` |
| Đơn huỷ / không có | đỏ | "Đơn đã huỷ" / "Không tìm thấy đơn" |

Tiến độ lưu trên máy đang quét (tải lại trang vẫn còn, tự xoá khi sang ngày mới). **Đổi tuyến** quay lại danh sách; **Làm lại** xoá tiến độ của các tuyến đang chọn.

**Tạo cấu hình tuyến** — mở project Apps Script (`clasp open-script`), chọn hàm rồi bấm **Run**:

| Hàm | Khi nào | Làm gì |
|---|---|---|
| `taoCauHinhTuyen` | Lần đầu | Lấy toạ độ từng phường/xã bằng Goong (từ địa chỉ của tối đa 3 đơn trong xã), gom các xã gần nhau thành Tuyến 1, 2, … (mỗi tuyến = một chuyến xe) ghi vào `config_tuyen`. Không chạy nếu sheet đã có dữ liệu. |
| `boSungTuyen` | Khi có xã mới | Chỉ thêm xã chưa có: vào tuyến gần nhất còn chỗ, nếu không thì mở tuyến mới. Không sửa dòng cũ. |

Giới hạn chỉnh trong sheet `cai_dat_tuyen` (tự tạo lần chạy đầu):

| ten | Mặc định | Ý nghĩa |
|---|---|---|
| `so_don_toi_thieu_moi_tuyen` | 30 | Một chuyến xe có ít nhất số đơn này (đếm theo `raw_data` lúc chạy) |
| `so_don_toi_da_moi_tuyen` | 45 | Một chuyến xe có nhiều nhất số đơn này (sức chở) |

Cách gom: mỗi tuyến bắt đầu từ xã ngoài cùng, lần lượt lấy xã gần nhất cho tới khi đủ số đơn tối thiểu (không vượt tối đa). Tuyến còn thiếu đơn ở cuối được tách ra, từng xã nhập vào tuyến gần nhất còn chỗ. Không giới hạn khoảng cách — vùng ngoại thành thưa đơn sẽ có tuyến dài hơn. Tuyến nào vẫn dưới tối thiểu (không còn tuyến gần còn chỗ) được liệt kê trong Execution log. Kết quả Goong chỉ được dùng khi nằm đúng quận/huyện của đơn; xã không định vị được ghi với `ten_tuyen` trống để điền tay.

`config_tuyen` (`ten_tuyen, phuong_xa, quan_huyen, lat, lng, so_don`) sửa tay được — đổi `ten_tuyen` để chuyển xã sang tuyến khác. Xã không tìm được toạ độ được ghi với `ten_tuyen` trống để điền tay. Muốn tạo lại từ đầu: xoá sheet `config_tuyen` rồi chạy `taoCauHinhTuyen`.

**Bản đồ (Goong):** ở màn hình quét: 🔵 các phường/xã của tuyến đã chọn, 🟢 thêm một điểm cho mỗi đơn quét được. Vị trí đơn lấy bằng cách gửi địa chỉ đơn sang Goong (chỉ khi quét, mỗi đơn một lần), lưu cache ở sheet `toa_do_don` (xoá dòng để định vị lại). Nếu Goong không đặt được địa chỉ vào đúng quận/huyện thì dùng điểm của phường/xã. API chỉ trả toạ độ của đơn vừa quét, không trả danh sách.

Key Goong: REST API key ở `gas/config.js` (`GOONG_API_KEY`, không đưa lên git); Maptiles key ở `web/config.js` (`goongMaptilesKey`, công khai — nên giới hạn tên miền trong trang quản trị Goong). Gói miễn phí Maptiles ~1.000 lượt tải bản đồ/tháng; bản đồ chỉ tải khi quét ở chế độ Tuyến.

## Bot Telegram (cảnh báo và lệnh trong nhóm)

Cùng bot và nhóm với thông báo Đồng kiểm (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` trong `gas/config.js`). Code: `gas/telegram-bot.js`.

- **13:00 và 19:00 — cảnh báo backlog:** đơn trong sheet `back_log` có cột `Nhóm hạn` là "Đến hạn hôm nay" hoặc "Quá hạn" (bỏ "Còn hạn"), mỗi mã một dòng `tracking_number - Còn lại (ngày), âm là quá hạn - Status đơn` (phần trống thì bỏ), mỗi mã một lần:
  ```
  🟡 Đến hạn hôm nay:
  GYEC3EFW - 0 - FAILED
  🔴 Quá hạn:
  GYEG469L - -9 - NEED_RETURN_TO_PARTNER_EOD
  ```
  Tiêu đề nhóm trạng thái của Kiểm kho có 📦 phía trước.
  Nhóm trống ghi `(không có)`. Danh sách dài tách nhiều tin, phần sau ghi `Quá hạn (tiếp):`. Không đọc được sheet thì gửi "Không đọc được dữ liệu: …".
- **23:00 — nhắc:** ảnh động đồng hồ báo thức (`web/reminder-alarm.gif`, phục vụ qua GitHub Pages) kèm chú thích chữ đậm `⏰ NHẮC 23:00 — CẬP NHẬT ĐƠN HÀNG LẤY` + `Bố Kiên | Bố Quân cập nhật đơn hàng lấy @VanKien0902 @Quanle0605` (người được gắn tên nhận thông báo kể cả khi tắt tiếng nhóm). Không gửi được GIF thì gửi chữ. Bot **ghim** tin (mọi thành viên nhận thông báo "đã ghim"), bỏ ghim tin nhắc hôm trước — cần cấp cho bot quyền admin "Pin messages"; thiếu quyền thì tin vẫn gửi, chỉ không ghim.
  Nút **✅ Đã cập nhật**: bấm thì tin ghi thêm `✅ <tên> đã cập nhật lúc HH:mm` (mỗi người một lần). **23:30** chưa ai bấm → bot trả lời tin nhắc bằng `⏰ NHẮC LẦN 2` kèm gắn tên. Trạng thái tin nhắc lưu ở Script Properties (`telegramReminder`).
  Hiệu ứng tin nhắn (message effect) của Telegram chỉ dùng được trong chat riêng, không dùng trong nhóm.
- **Lệnh trong nhóm** (gõ `/` để thấy danh sách): `/menu` gửi tin có nút **Backlog | Kiểm kho**; bấm Backlog (hoặc `/backlog`) gửi tin như trên; bấm Kiểm kho (hoặc `/kiemkho`) gửi đơn trong `raw_data` nhóm theo `trang_thai`, kèm số đơn mỗi nhóm (đơn chưa có trạng thái không gửi). Bot chỉ trả lời trong nhóm đã cấu hình.
- **Giờ gửi chính xác:** mỗi lần gửi dùng trigger chạy một lần (`at`), chạy xong tự hẹn lần kế tiếp; trigger hằng ngày `lapLichTelegram` lúc 03:00 dựng lại lịch nếu có lần bị lỗi.
- **Webhook:** Telegram gửi lệnh/nút về `doPost` của web app, URL có `?tg=<mã bí mật>` (suy ra từ token, chỉ Telegram biết). Mỗi `update_id` chỉ xử lý một lần (Telegram có thể gửi lại).

**Cài đặt (một lần, chủ script):** sau khi `clasp push`, mở trình soạn thảo Apps Script (`clasp open-script`), chọn hàm `caiDatTelegram` → Run → cấp quyền (thêm quyền quản lý trigger). Hàm này tạo lịch, đặt webhook và danh sách lệnh; chạy lại không bị trùng. Sau đó mới `clasp update-deployment` (bản deploy mới cần quyền đã cấp). Kiểm tra: chạy `kiemTraTelegram` (webhook đúng, số update đang chờ, lỗi gần nhất).

## Cấu trúc

```
web/                  giao diện (GitHub Pages, deploy tự động khi push main)
  index.html, style.css
  config.js           URL API Apps Script (/exec)
  lookup.js           logic tra cứu phía client (được test bằng Node)
  order-map.js        bản đồ Goong ở chế độ Tuyến: điểm xã + đơn đã quét (tải thư viện khi cần)
  app.js              điều khiển: tải dữ liệu, nhập liệu, camera, giọng nói
gas/                  backend Apps Script
  appsscript.json     manifest (chạy bằng quyền người deploy, truy cập ẩn danh)
  Code.js             doGet: ?action=data → JSON; không tham số → link sang giao diện
                      doPost {action:'trip'|'endTrip'|'dongkiem'|'trahang'|'kiemkho'}: lưu / kết thúc chuyến, ghi đồng kiểm / trả hàng / kiểm kho
  routes.js           taoCauHinhTuyen / boSungTuyen: gom phường/xã thành tuyến (config_tuyen)
  goong.js            gọi Goong geocode (kiểm tra đúng quận/huyện)
  telegram.js         gửi tin nhắn vào nhóm Telegram (thông báo Đồng kiểm)
  telegram-bot.js     tin cảnh báo backlog 13:00/19:00, nhắc 23:00, lệnh /menu /backlog /kiemkho (webhook doPost ?tg=)
  locate.js           ?action=locate&code=: toạ độ một đơn cho bản đồ (cache toa_do_don)
  trips.js            createTrip / endTrip / listTrips / openTrips: chuyến đi ở sheet chuyen_di
  scan-rounds.js      pendingPu (?action=pendingpu) / saveDongKiem / saveTraHang / saveKiemKho: danh sách chờ lấy; đơn nhận / trả / kiểm kho ở sheet data_dong_kiem / tra_hang / kiem_kho
  config.example.js   mẫu config — copy thành config.js (git-ignored)
pc-typer/             chương trình cho máy tính của chế độ Quét QR (đóng gói thành web/pc-typer.zip khi deploy)
  HUONG-DAN.txt       hướng dẫn cài đặt (Windows + Mac), kết nối điện thoại
  windows/start.cmd, windows/pc-typer.ps1   server HTTPS trong LAN + gõ phím (PowerShell, C# biên dịch khi chạy)
  mac/start.command, mac/server.mjs         cùng giao thức cho macOS (Node.js, osascript)
test/lookup.test.js   test logic tra cứu + backend
test/pc-typer-mac.test.js   test pc-typer bản Mac (giao thức, osascript, mã kết nối, TLS)
.github/workflows/pages.yml   test + đóng gói pc-typer.zip + deploy web/ lên GitHub Pages
```

## Phát triển & triển khai

Yêu cầu: Node ≥ 20, [`clasp`](https://github.com/google/clasp) đã đăng nhập, bật Apps Script API tại https://script.google.com/home/usersettings.

```bash
cp gas/config.example.js gas/config.js   # điền SHEET_ID, PENDING_PU_SHEET_ID, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
npm test                                 # chạy test
clasp push --force                       # đẩy code lên Apps Script
clasp update-deployment <DEPLOYMENT_ID>  # cập nhật backend, giữ nguyên URL
clasp list-deployments                   # xem DEPLOYMENT_ID
```

Giao diện tự deploy khi push lên `main`. Đổi URL backend trong `web/config.js`.

Lần deploy đầu, chủ script phải mở script editor, chạy hàm `getLookupData` một lần và cấp quyền đọc Google Sheets. Sau đó web app mới truy cập ẩn danh được.

Tài khoản deploy cần quyền xem sheet. Sheet có thể để riêng tư: web app đọc bằng quyền người deploy.
