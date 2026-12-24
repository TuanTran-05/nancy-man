# Collector: health nội bộ của EduTrack (S3 W3c) và path backup mới (W5b)

Mọi lệnh `sudo` do người vận hành chạy. Không `cat`, in hay dán token.

## Trạng thái mặc định

Không có drop-in ⇒ collector vẫn đọc `OPS_APP_URL` (`/api/v1/{liveness,health}` công khai).
Đường này chạy được cả trước và sau W3a. Sau W3a chỉ mất `release` và `postgres` trên bảng
giám sát; không phát sinh cảnh báo.

## Bật listener nội bộ (W3c)

Điều kiện: Platform W3a đã chạy ổn và là floor rollback; bản Ops có W3c đã deploy.

1. Kiểm file token đã được `deploy/vps/install-health-token.sh` (repo Platform) cài:
   `sudo stat -c '%U:%G %a %s' /etc/edutrack/health-token` phải ra `root:root 600 65`.
2. Kiểm `/etc/edutrack-ops/collector.env` không khai `OPS_APP_HEALTH_TOKEN_FILE`
   (EnvironmentFile ghi đè drop-in).
3. Cài drop-in:

   ```sh
   sudo install -d -o root -g root -m 0755 /etc/systemd/system/edutrack-ops-collector.service.d
   sudo install -o root -g root -m 0644 \
     /srv/edutrack-ops/current/deploy/ops/systemd/optional/edutrack-ops-collector.service.d/20-platform-health.conf \
     /etc/systemd/system/edutrack-ops-collector.service.d/20-platform-health.conf
   sudo systemctl daemon-reload
   sudo systemctl restart edutrack-ops-collector.service
   sudo systemctl is-active edutrack-ops-collector.service
   ```

4. Sau khoảng 1 phút, trên console Ops: `app_liveness` và `app_health` là `healthy`, có
   `release` khớp bản đang chạy, `app_health` có `postgres: ok`.

## Cảnh báo sau khi bật

- `app_identity_missing` (warning): listener trả 200 nhưng không có `release`. Token thiếu
  hoặc lệch. Sau khi Platform đổi token: chạy lại `install-health-token.sh`, reload app, rồi
  `sudo systemctl restart edutrack-ops-collector.service` (credential chỉ nạp lúc start).
- `app_liveness_unreachable` / `app_health_unreachable` (critical): không kết nối được
  `127.0.0.1:3001` hoặc health trả lỗi. Collector không tự lùi về đường công khai.

## Gỡ (bắt buộc trước khi hạ Platform xuống dưới W3a)

```sh
sudo rm /etc/systemd/system/edutrack-ops-collector.service.d/20-platform-health.conf
sudo systemctl daemon-reload
sudo systemctl restart edutrack-ops-collector.service
```

Nếu không gỡ, hạ Platform sẽ làm hai monitor app báo critical dù app vẫn chạy.

## Path backup mới (chỉ sau W5b)

Chưa làm khi Platform còn ghi backup ở path cũ. Lấy path thật từ script cài W5b; thiết kế dự
kiến cây `/var/lib/edutrack-backup/` (ancestor root).

1. Cấp cho `edutrack-ops-collector` quyền **chỉ đọc** đúng thư mục backup và log offsite
   (group đọc theo script W5b). Không cấp quyền vào `state/` hay `/etc/edutrack-backup`.
2. Sao lưu `collector.env`, đổi `OPS_BACKUP_DIR` (và `OPS_BACKUP_OFFSITE_LOG_PATH` nếu đang
   khai) sang path mới, rồi restart collector.
3. Nghiệm thu: monitor `backup` thấy bản backup mới nhất, có checksum và xác nhận offsite.
   Collector không đọc được thư mục thì monitor báo `backup_stale`.
4. Hoàn tác: khôi phục `collector.env` đã sao lưu và restart.
