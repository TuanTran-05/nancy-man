# Kích hoạt checkpoint B2 cho U6 retention

Runbook này dành cho TL khi phát hành OM-37R-B2. Không chạy các bước host trong phiên code/review. Timer và feature flag `retention_purge` giữ OFF cho tới khi cửa sổ kích hoạt được duyệt.

## Thiết kế lưu trữ

- Adapter ghi checkpoint đã ký vào file local `latest.json` bằng atomic write hiện có, sau đó gọi `rclone copyto` qua argv tới `<POSTGRES_BACKUP_RCLONE_REMOTE>/privileged-audit-checkpoints/latest.json`.
- `POSTGRES_BACKUP_RCLONE_REMOTE` dùng cùng tên cấu hình và cú pháp `remote:path` như backup offsite (`deploy/vps/backup-postgres.sh`); giá trị ví dụ trong cấu hình mẫu là `offsite:edutrack`. TL lấy root đang dùng từ quy trình backup hiện hành, không tạo B2 key mới.
- Khi đọc, adapter lấy object từ remote B2 rồi so sánh byte-for-byte với file local. Thiếu một phía, lệch nội dung, lỗi `rclone`, hoặc lỗi upload đều fail-closed. Lỗi upload làm transaction PostgreSQL rollback trước anchor/purge. File local có thể giữ checkpoint pending; nếu hai bản lệch thì giữ timer/flag OFF và chuyển TL xử lý reconcile theo audit chain, không tự ghi đè object.
- Chỉ có object `latest.json` dưới prefix riêng `privileged-audit-checkpoints/`; lệnh adapter không xóa hoặc đồng bộ object khác.

## Cài credential và cấu hình remote

1. Cài release Ops có OM-37R-B2 và unit `edutrack-ops-u6-retention.service`. Xác nhận timer vẫn disabled và `retention_purge` vẫn OFF.
2. Trên host, TL tạo khóa Ed25519 riêng cho U6. Unit đã dùng credential reference `ops-u6-checkpoint-signing-key` và key ID `ops-u6-ed25519-v1`:

   ```sh
   sudo install -d -o root -g root -m 0700 /etc/edutrack-ops/credentials
   sudo sh -c 'umask 077; openssl genpkey -algorithm ED25519 -out /etc/edutrack-ops/credentials/ops-u6-checkpoint-signing-key'
   sudo chown root:root /etc/edutrack-ops/credentials/ops-u6-checkpoint-signing-key
   sudo chmod 0600 /etc/edutrack-ops/credentials/ops-u6-checkpoint-signing-key
   ```

   Không đưa private key vào environment, argv, journal, repo hoặc status file. systemd `LoadCredential` đọc file root-only lúc chạy job.
3. Trong `/etc/edutrack-ops/api.env`, cấu hình `POSTGRES_BACKUP_RCLONE_REMOTE` bằng đúng `remote:path` root mà backup offsite đang dùng. Cấp cho retention service quyền đọc cùng rclone config hiện có bằng cơ chế credential/config của host; nếu dùng `RCLONE_CONFIG`, trỏ tới file config đã được bảo vệ và khả dụng cho service `edutrack-ops-retention`. Không chép B2 key vào biến environment và không tạo remote/key thay thế.
4. Đảm bảo binary `rclone` có trong `PATH` của unit. Kiểm tra unit nhận được các biến cấu hình và `LoadCredential` mà không in giá trị credential ra terminal/log. Adapter tự thêm `privileged-audit-checkpoints/latest.json` vào remote root.

## Dry-run và bật timer

1. Giữ `retention_purge` OFF trong khi kiểm tra. Để chạy CLI qua credential context của unit ở chế độ dry-run, tạo runtime drop-in tạm:

   ```sh
   sudo install -d -o root -g root -m 0755 /run/systemd/system/edutrack-ops-u6-retention.service.d
   sudo tee /run/systemd/system/edutrack-ops-u6-retention.service.d/90-u6-dry-run.conf >/dev/null <<'EOF'
   [Service]
   ExecStart=
   ExecStart=/usr/bin/node /srv/edutrack-ops/current/apps/processor/dist/apps/processor/src/jobs/privilegedAuditRetention.js --dry-run
   EOF
   sudo systemctl daemon-reload
   sudo systemctl start edutrack-ops-u6-retention.service
   sudo journalctl -u edutrack-ops-u6-retention.service -n 20 --no-pager
   sudo rm /run/systemd/system/edutrack-ops-u6-retention.service.d/90-u6-dry-run.conf
   sudo systemctl daemon-reload
   ```

   Với flag OFF, kết quả mong đợi là `status: disabled`; nếu TL đã bật flag trong cửa sổ được duyệt thì dry-run trả `status: dry-run`, `prunedEntries: 0`. Dry-run chỉ xác nhận DB/flag path; nó không nạp signing key và không đọc/ghi B2.
2. Trước khi bật flag, dùng cùng rclone config và service identity để chạy lệnh chỉ đọc `rclone lsjson --stat "$REMOTE_ROOT/privileged-audit-checkpoints/latest.json"`, trong đó `REMOTE_ROOT` là giá trị `remote:path` đã cấu hình ở `POSTGRES_BACKUP_RCLONE_REMOTE`. Nếu object chưa được tạo, B2 có thể trả empty-directory result; remote/auth/parse error thì dừng. Xem [rclone lsjson](https://rclone.org/commands/rclone_lsjson/) để biết output `--stat` trên bucket backend. Không dùng `sync`, `delete` hoặc `purge`.
3. Trước khi thử dry-run với flag đang ON, cài lại runtime drop-in ở bước 1 và xác nhận `systemctl cat` cho thấy `ExecStart` kết thúc bằng `--dry-run`. Chạy service, kiểm tra `status: dry-run`, `prunedEntries: 0` và cutoff; sau đó xóa drop-in, daemon-reload, rồi xác nhận `ExecStart` gốc vẫn là `--apply`. Không start service trong lúc `ExecStart` gốc đang là `--apply` để kiểm tra dry-run.
4. Bật lịch sau cùng:

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl enable --now edutrack-ops-u6-retention.timer
   sudo systemctl is-enabled edutrack-ops-u6-retention.timer
   sudo systemctl list-timers edutrack-ops-u6-retention.timer
   ```

   Theo dõi lượt `--apply` đầu tiên qua status/journal Ops. Nếu có `PRIVILEGED_AUDIT_RCLONE_FAILED`, `PRIVILEGED_AUDIT_RCLONE_TIMEOUT`, `PRIVILEGED_AUDIT_CHECKPOINT_REMOTE_MISMATCH` hoặc `PRIVILEGED_AUDIT_CHECKPOINT_REPLICA_MISMATCH`, job phải dừng trước purge; disable timer và flag tới khi TL xác minh/reconcile.

## Rollback vận hành

Nếu chưa có checkpoint được purge, tắt timer và đặt `retention_purge` OFF. Không xóa file local hoặc object B2 trong rollback. Giữ cả hai bản để TL kiểm tra signature, anchor và chain; sửa tiến qua adapter có kiểm chứng rồi mới bật lại.
