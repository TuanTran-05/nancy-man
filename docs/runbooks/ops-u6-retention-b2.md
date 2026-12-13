# Kích hoạt checkpoint B2 cho U6 retention

Runbook này dành cho cửa sổ vận hành được duyệt. Trong phiên code/review không cài unit, bật timer, thay đổi feature flag hoặc gọi B2 thật. `edutrack-ops-u6-retention.timer` và `retention_purge` phải giữ OFF cho tới khi TL duyệt thời điểm kích hoạt.

## Ranh giới tiến trình

- `edutrack-ops-u6-retention.service` chạy dưới `edutrack-ops-retention`. Unit này chỉ nạp credential DB và khóa Ed25519. Nó ghi checkpoint đã ký atomically vào `/var/lib/edutrack-ops/audit-checkpoint/spool/latest.json`; nó không nạp rclone config và không chạy `rclone`.
- `edutrack-ops-audit-checkpoint-upload.service` chạy dưới `deploy`, cùng identity offsite backup hiện có. Unit chỉ nạp rclone config hiện có bằng `LoadCredential`; không có credential DB hoặc khóa ký. Bản sao credential trong `%d/rclone.conf` chỉ được truyền cho subprocess rclone. Unit bị chặn khỏi `/run/credentials/edutrack-ops-u6-retention.service`.
- Group riêng `edutrack-ops-audit-checkpoint` cho uploader quyền đọc spool nhưng không ghi; retention được ghi spool và chỉ đọc receipt. Spool và receipt dùng mode `2750`, file dùng `0640`. Uploader chỉ được ghi `/var/lib/edutrack-ops/audit-checkpoint/receipt`.
- Path unit gọi uploader khi `latest.json` đổi. Uploader gửi object `privileged-audit-checkpoints/latest.json`, đọc lại object từ B2, so byte và SHA-256, rồi atomically ghi receipt `{checkpointId, sha256, objectKey, uploadedAt}`.

## Hai pha và fail-closed

Retention xác minh chuỗi audit rồi ký checkpoint, ghi spool, và chờ receipt khớp checkpoint ID, SHA-256 cùng object key. Chỉ sau khi receipt hợp lệ job mới ghi anchor và purge. Thiếu receipt, receipt sai, upload/readback lỗi hoặc timeout đều làm transaction rollback trước purge. Lượt chạy sau có thể thử lại cùng checkpoint; uploader có thể ghi lại cùng object và receipt một cách idempotent.

## Chuẩn bị trong cửa sổ được duyệt

1. Phát hành phiên bản đã review. Giữ timer và `retention_purge` OFF. Tạo group và hai thư mục theo assets `edutrack-ops-audit-checkpoint.sysusers.conf` và `edutrack-ops-audit-checkpoint.tmpfiles.conf`; xác nhận chủ sở hữu, group và mode khớp file cấu hình.
2. Cài các unit uploader và path cùng environment example `audit-checkpoint-upload.env.example`. Trong `/etc/edutrack-ops/audit-checkpoint-upload.env`, đặt `POSTGRES_BACKUP_RCLONE_REMOTE` bằng remote root offsite đang dùng. Không thêm B2 key vào environment hoặc repo.
3. Dùng cùng rclone config của offsite backup cho identity `deploy` (`/home/deploy/.config/rclone/rclone.conf`); giữ quyền đọc giới hạn cho identity backup hiện có. systemd nạp file thành credential riêng của uploader. Không sao chép credential sang signer/retention.
4. Tạo khóa Ed25519 U6 theo quy trình credential hiện hành; giữ private key root-only và nạp qua `LoadCredential` của retention. Không đưa khóa vào environment, argv, journal, repo hoặc status.
5. Reload systemd và xác nhận nội dung hai service: retention có đúng DB/key credentials và quyền ghi spool/đọc receipt; uploader có đúng rclone credential và quyền đọc spool/ghi receipt. Xác nhận timer retention vẫn disabled và `retention_purge` vẫn OFF. Sau đó bật `edutrack-ops-audit-checkpoint-upload.path` để uploader chờ spool mới:

   ```sh
   sudo systemctl enable --now edutrack-ops-audit-checkpoint-upload.path
   sudo systemctl is-enabled edutrack-ops-audit-checkpoint-upload.path
   ```

## Kiểm tra và bật retention

1. Khi flag OFF, chạy retention dry-run theo quy trình hiện hành để xác nhận trạng thái `disabled`; dry-run không kiểm chứng B2.
2. Trong cửa sổ đã duyệt, xác nhận remote root và credential bằng lệnh rclone chỉ đọc dưới identity `deploy`, ví dụ `rclone lsjson --stat "$REMOTE_ROOT/privileged-audit-checkpoints/latest.json"`. Nếu object chưa có, chấp nhận phản hồi empty-directory của backend; lỗi auth hoặc remote thì dừng. Không dùng `sync`, `delete` hoặc `purge`.
3. Chỉ sau khi preflight và flag được duyệt, bật lịch:

   ```sh
   sudo systemctl enable --now edutrack-ops-u6-retention.timer
   sudo systemctl is-enabled edutrack-ops-u6-retention.timer
   sudo systemctl list-timers edutrack-ops-u6-retention.timer
   ```

4. Theo dõi journal/status của cả retention và uploader. Xác nhận receipt có checkpoint ID và SHA-256 đúng với spool, sau đó xác nhận kết quả retention. Khi thấy `PRIVILEGED_AUDIT_CHECKPOINT_RECEIPT_MISSING`, `PRIVILEGED_AUDIT_CHECKPOINT_RECEIPT_MISMATCH`, lỗi rclone, timeout hoặc replica mismatch, tắt timer và trả `retention_purge` về OFF; không xóa spool, receipt hoặc object B2.

## Rollback vận hành

Đặt `retention_purge` OFF và tắt timer. Giữ nguyên spool, receipt và object B2 để đối chiếu signature, anchor và chain. Chỉ tiếp tục sau khi xác định được nguyên nhân và có checkpoint khớp; không tự xóa hoặc ghi đè bản lệch.
