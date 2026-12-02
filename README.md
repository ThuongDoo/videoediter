# Reels Batch Editor

Web edit video hàng loạt cho Facebook Reels. Chỉ có frontend: video được xử lý ngay trong trình duyệt bằng ffmpeg.wasm.

## Chạy thử

```bash
npm install
npm run dev      # mở http://localhost:5173
```

## Build và deploy

```bash
npm run build    # kết quả nằm trong thư mục dist/
```

Đưa thư mục `dist/` lên Vercel, Netlify hoặc bất kỳ hosting tĩnh nào.
Lưu ý: file `ffmpeg-core.wasm` nặng khoảng 32MB, vượt giới hạn 25MB/file của Cloudflare Pages.

## Chức năng
- Chọn nhiều video (hoặc kéo thả), chọn thư mục nhạc
- Mỗi video nhận thông số ngẫu nhiên: zoom/crop, tốc độ, độ sáng/tương phản/bão hoà, bitrate
- Ghép nhạc ngẫu nhiên: tự lặp nếu nhạc ngắn, bắt đầu ở vị trí ngẫu nhiên nếu nhạc dài, fade in/out
- Âm thanh: thay hẳn bằng nhạc, trộn với âm gốc, hoặc giữ âm gốc
- Xuất 9:16 (720×1280 / 1080×1920) với nền mờ, lấp đầy hoặc viền đen
- Xoá metadata
- Lưu thẳng vào thư mục (Chrome/Edge) hoặc tải về Downloads
- Cài đặt được nhớ lại cho lần sau

## Cấu trúc
- `src/engine.js`: tải FFmpeg, đọc thông tin video, tạo lệnh edit
- `src/main.js`: giao diện, hàng đợi, lưu file
