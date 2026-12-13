# Ops host CLI

Run operator commands through the root-owned `edutrack-ops` wrapper. It starts a transient systemd
oneshot as `edutrack-ops-api`, loads `/etc/edutrack-ops/api.env`, and copies only the credentials
required by that command into systemd's private credential directory. Do not invoke the internal
`edutrack-ops-cli` binary with `sudo -u edutrack-ops-api`; that bypasses the environment and
credential setup.

## Feature flags

```sh
sudo edutrack-ops flags list
sudo edutrack-ops flags set workflow_write off --reason "<change reference and reason>"
```

`flags set` writes the flag and its audit record in one transaction. Use an approved change reason.

## Freeze status

```sh
sudo edutrack-ops freeze status
sudo edutrack-ops freeze status --live
```

`--live` reads the freeze flag from the verifier database. The wrapper loads the Ops database and
`platform-verifier-database-url` credentials for this command.

Freeze changes and drain checks use the same wrapper:

```sh
sudo edutrack-ops freeze on --reason "<incident or maintenance reason>"
sudo edutrack-ops freeze wait-drain --timeout 300
sudo edutrack-ops freeze off --reason "<recovery verified>"
```

The freeze write credential reference must be `ops-freeze-operator-database-url` in
`OPS_FREEZE_OPERATOR_URL_REFERENCE`. Never pass a database URL as an argument or environment value.

## Platform staff TOTP

These commands require a real interactive terminal. The wrapper uses systemd-run's PTY mode for the
enrollment prompt; the one-time code is entered interactively and is never an argument.

```sh
sudo edutrack-ops totp-enroll --auth-uid <authUid>
sudo edutrack-ops totp-reset --auth-uid <authUid>
sudo edutrack-ops totp-rotate --auth-uid <authUid>
```

Confirm the Platform staff identity and admin status before selecting an operation. The CLI loads
only the Ops database, MFA encryption key, and platform TOTP enroller database credentials.
