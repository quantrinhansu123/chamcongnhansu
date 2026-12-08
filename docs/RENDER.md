# Bản test Render Free + Supabase

Mã nguồn triển khai: `huybitvvt/chamcongeco-next`, nhánh `main`. `render.yaml` khai báo một Docker Web Service gói **Free** ở Singapore và một Static Site. Không tạo Render PostgreSQL hoặc ổ đĩa trả phí.

## Supabase

Tạo project test riêng trên gói Free, ưu tiên Singapore. Không dùng dữ liệu nhân viên thật để kiểm thử hạ tầng.

Chạy lần lượt `backend/supabase/schema.sql` và `backend/supabase/003_runtime.sql` bằng SQL Editor hoặc CLI. Lấy Project URL và server secret/service-role key; chỉ đưa khóa này vào backend Render. API tự tạo bucket `attendance-photos` với `public=false`, giới hạn JPEG 5 MB và từ chối chạy nếu bucket đã bị công khai.

## Render

Tạo Blueprint từ repo và chọn `render.yaml`. Điền:

| Biến backend | Giá trị |
| --- | --- |
| `SUPABASE_URL` | URL HTTPS của project test |
| `SUPABASE_SECRET_KEY` | Secret/service-role key của project test |
| `FACE_CORS_ORIGINS` | URL HTTPS thực tế của Static Site, không có dấu `/` cuối |

Nếu tên miền chưa bị dùng, frontend dự kiến là `https://chamcongeco-test.onrender.com`. Luôn kiểm tra URL Render trả về; nếu có hậu tố, sửa `FACE_CORS_ORIGINS` đúng URL đó và redeploy backend. Không dùng CORS `*`. Hai khóa admin/kiosk được Render tạo riêng; lưu và bàn giao qua kênh riêng, không commit hoặc đặt trong `VITE_*`.

Production mặc định yêu cầu mã quản trị và mã trạm từ 32 ký tự và khóa trạm mặc định bằng cổng xác thực (`401` khi chưa gửi mã). Để dùng mã từ 10 ký tự, thêm `FACE_PRODUCTION_API_KEY_MIN_LENGTH=10` trong Environment của backend Render rồi đặt `FACE_ADMIN_API_KEY` và `FACE_KIOSK_API_KEY` theo nhu cầu. Hai mã phải khác nhau và chỉ chứa ký tự ASCII không có khoảng trắng.

Nếu muốn trạm chấm công vào thẳng màn hình chấm công/tổng hợp công cá nhân qua khuôn mặt mà không bắt nhập mã trạm, thêm biến môi trường `FACE_PUBLIC_KIOSK=true` trong Environment của backend service trên Render (ví dụ `chamcongnhansu`) rồi chọn **Save and deploy**. Khi bật cờ này, toàn bộ route quản trị vẫn trả `403` nếu thiếu `FACE_ADMIN_API_KEY`, mã sai vẫn trả `401`, và `/api/me/*` vẫn bắt buộc xác thực khuôn mặt sống (`X-Employee-Session`). Chọn **Save and deploy** sau khi thay đổi cấu hình.

Cấu hình chế độ nhận diện khuôn mặt 24/24 trên Render (tùy chọn):
- `FACE_RECOGNITION_MODE`: `nearest` *(mặc định — chỉ ưu tiên bắt và nhận diện 1 khuôn mặt gần camera nhất khi có nhiều người trong khung hình)* hoặc `multi` *(nhận diện đồng loạt nhiều khuôn mặt cùng lúc)*.
- `FACE_MAX_IDENTIFY_FACES`: số khuôn mặt tối đa mỗi lượt khi bật `FACE_RECOGNITION_MODE=multi` *(mặc định `4`, hợp lệ `1..15`)*.
- `FACE_LIVENESS_MODE`: `crowd_balanced` *(mặc định — 2 model MiniFASNet khi có 1 mặt, scale `2.7` theo lô khi ≥2 mặt đứng cạnh nhau)* hoặc `strict` *(luôn chạy đủ 2 model)*.
- `FACE_MULTI_DETECTOR_SIZE`: kích thước detector cho chế độ `multi` *(mặc định `640`)*.

Docker build nhận `FACE_DOWNLOAD_MODELS=1`, tải đủ bốn model và xác minh SHA-256 trước khi tạo image. Khởi động dùng `$PORT`, một Uvicorn worker và một luồng CPU cho AI. Không cần chạy bước tải model sau deploy. Docker Compose tiếp tục dùng volume model như trước vì build arg mặc định là `0`.

Frontend dùng Bun 1.4.0/Node 24.14.0, tự chuẩn bị MediaPipe/model local và lấy `VITE_API_URL` từ URL backend trong Blueprint. Nếu tạo dịch vụ bằng CLI/API, phải cấu hình Dockerfile `backend/Dockerfile`, context repo root; frontend root `frontend`, build `bun install --frozen-lockfile && bun run build`, publish `dist`, cùng các biến, rewrite và headers trong Blueprint. Không truyền khóa Supabase hoặc khóa admin/kiosk vào frontend.

## Kiểm tra trước khi giao link

1. Chờ backend `/readyz` trả 200; health check này chỉ đạt sau khi nạp model, đọc gallery và kiểm tra bucket private.
2. Mở frontend HTTPS: đăng nhập admin và kiosk riêng; kiosk không được mở chức năng quản trị. Kiểm tra CORS từ đúng origin, camera và tài nguyên WASM/model.
3. Đăng ký một hồ sơ thử có đồng ý, chấm vào/ra, gửi lại cùng UUID để xác minh không ghi trùng. Kiểm tra ảnh chỉ đọc được bằng server secret.
4. Restart backend rồi kiểm tra hồ sơ, công, biên nhận UUID và ảnh vẫn còn ở Supabase. Không chấp nhận bản test nếu đang ghi SQLite hoặc ảnh lên filesystem Render.
5. Ghi lại thời gian xử lý và RAM trên Render; chưa có số đo cloud thì không suy ra từ benchmark local.

Backend Free có thể ngủ khi không hoạt động. Khi mở lại, chờ `https://<backend>/readyz` sẵn sàng trước khi nhập mã truy cập; màn đăng nhập có timeout ngắn hơn thời gian khởi động máy chủ. Theo dõi quota database, Storage, bandwidth/build; không nâng cấp gói trả phí tự động. Kiểm tra các hạn mức hiện hành tại [Render Free](https://render.com/docs/free) và [Supabase Pricing](https://supabase.com/pricing).

Giám sát UptimeRobot: tạo HTTP(s) monitor trỏ tới `https://<backend>/healthz`, chu kỳ 5 phút, timeout 60 giây. Endpoint hỗ trợ cả GET và HEAD (phương thức mặc định của HTTP monitor), không cần mã truy cập và không chạy nhận diện hoặc truy vấn DB cho mỗi lần kiểm tra. Monitor này kiểm tra tiến trình; `/readyz` tiếp tục kiểm tra model/gallery/kho dữ liệu cho Render. Request định kỳ giúp hạn chế ngủ do idle; không loại bỏ các giới hạn hoặc restart của gói Free.

Bản test chỉ dùng để nghiệm thu với ít người. Camera thật, độ chính xác nhận diện/chống giả mạo và tải đồng thời phải kiểm tra tại thiết bị khách hàng.
