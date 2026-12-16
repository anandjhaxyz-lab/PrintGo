# PrintGo Printer Agent — Installation & Operational Guide

## Overview
The PrintGo Printer Agent runs on the kiosk or college PC hardware, communicates with the cloud backend via WebSocket, manages hardware-level End-to-End Encryption (E2EE) keys, polls the Windows Print Spooler, and persists crash-durable print job state in a local append journal.

---

## Standard Fresh Installation Sequence

To install and commission the PrintGo Agent on a clean Windows machine:

### 1. Install Dependencies
Open an Administrator PowerShell or Command Prompt:
```cmd
cd C:\PrintGo\printer-agent
npm install
```

### 2. Run Dedicated Provisioning Once
Run `provision_agent.bat` to initialize the installation marker and crash-durable journal:
```cmd
provision_agent.bat
```
This performs a genuine first-time provisioning:
- Creates the Agent E2EE RSA keypair in keys\public.pem and keys\private.pem only on a genuine fresh installation when both files are absent.
- Creates a signed data\.fresh_provisioning_in_progress marker before writing identity artifacts; the marker is removed only after successful completion.
- Generates a cryptographically random UUID for `installationId`.
- Records the ISO `provisionedAt` timestamp in `data\.installation_marker`.
- Creates a clean, empty `data\jobs.journal.json` with the current journal schema version 2.
- Leaves PM2 untouched.

### 3. Verify Journal, Installation Marker, and Agent RSA Keys
Verify the installation state files and Agent RSA key files in their separate folders:
```cmd
dir data\
REM Expected output contains:
REM   .installation_marker
REM   jobs.journal.json

dir keys\
REM Expected output contains:
REM   public.pem
REM   private.pem
```

### 4. Start Agent Normally Using PM2
Launch the agent under PM2 process management without any provisioning flags:
```cmd
pm2 start index.js --name "PrintGo_Agent" --restart-delay 5000 --max-restarts 100
pm2-startup install
pm2 save
```
> **CRITICAL INVARIANT:** Normal PM2 startup must **never** include `--provision` or `--force-reprovision`. The agent reads its existing marker and journal on boot.

### 5. Verify Backend Registration & Printer Connectivity
Inspect the agent logs:
```cmd
pm2 logs PrintGo_Agent --lines 50
```
Verify:
- Existing Agent RSA keypair validated and loaded after fresh provisioning or on normal startup.
- `✅ Validated local Windows printer: <PRINTER_NAME>`.
- `✅ Connected to cloud backend!`.
- `✅ Registration Success. Machine: <MACHINE_NAME>`.

---

## Over-The-Air (OTA) Updates

- Automated updates are triggered via the Windows Scheduled Task `PrintGo_OTA_Updater`.
- The task runs `update_agent.bat` -> `node updater.js`.
- Updates checkout the backend-pinned Git commit, run `npm install --production`, and restart the PM2 process:
  ```javascript
  execSync('pm2 restart PrintGo_Agent', { stdio: 'inherit' });
  ```
- **Durability Guarantee:** PM2 restarts the Agent using its existing process definition (unprovisioned). The existing `.installation_marker` and `jobs.journal.json` are fully preserved.

---

## Protection Against Accidental Overwrite

- If `provision_agent.bat` is executed on an already-provisioned machine:
  - It detects the existing journal and installation marker.
  - It **strictly refuses** to provision and halts with code 1.
  - Customer job history and marker UUID are untouched.
- Normal Agent startup validates both E2EE RSA PEM files before journal initialization or backend connection; runtime never generates replacement keys.
- If an existing machine is missing either E2EE RSA key file, normal provisioning refuses to recreate it; operator recovery from a verified backup is required.
- Authorized force-reprovision does not rotate or regenerate the Agent E2EE RSA keypair.
- If an existing machine has its journal accidentally deleted or corrupted:
  - Normal startup fails closed (`isCorrupted = true`).
  - Standard provisioning is blocked to prevent silent loss of in-flight print status.

> [!WARNING]
> **No Manual Deletion of State Files:**
> Operators must never manually delete `data\.installation_marker`, `data\jobs.journal.json`, or `keys\private.pem` without a formal decommissioning procedure, verified backup, and explicit operator authorization. Deleting state files triggers an inconsistent identity halt and prevents automatic reconciliation.

---

## Recovering Interrupted Fresh Provisioning

If power, Windows, DPAPI, or disk persistence interrupts the first-time setup, the file data\.fresh_provisioning_in_progress remains. Normal Agent startup is blocked while this marker exists.

1. Keep the Agent stopped. Do not delete the marker, RSA keys, installation marker, journal, secret, or installation identity key files.
2. Confirm that the original machine's MACHINE_KEY is still configured in .env.
3. From the printer-agent folder, run the explicit recovery command:

       node src\provision.js --resume-fresh-provisioning

4. Recovery validates the marker's HMAC and installation ID, validates any existing RSA/DPAPI material, and refuses to proceed if the journal contains job history or an installation identity keypair is partial.
5. Only after recovery succeeds and the in-progress marker has been removed may the Agent be started normally.

If the marker is missing, corrupted, fails integrity verification, or any protected keypair is incomplete, stop and use the formal operator recovery process with a verified backup. Do not substitute --force-reprovision for interrupted fresh-install recovery.

---
## Agent / Provisioning Lifecycle Lock

The Agent runtime and provisioning utility use the same exclusive lock at
data\.agent_lifecycle.lock. This prevents provisioning and Agent startup from
running concurrently. A second process fails closed with AGENT_LIFECYCLE_LOCKED.

The lock is released automatically during a normal process exit. After a power loss
or forced termination, a stale lock may remain. It is never deleted automatically.
Before an operator removes a stale lock, verify the recorded PID and host and confirm
that no Agent or provisioning process is running for this installation. Preserve a
copy of the lock metadata and installation state before manual recovery. Never remove
a lock merely because it is old.
### Read-only Stale Lock Diagnostic

Run this command from the Agent project directory:

    node src\agentLifecycleLockDiagnostics.js

The diagnostic reports lock metadata and whether the recorded local PID can be probed.
It never changes or deletes the lock. A present PID may have been reused; a missing PID,
different host, unreadable file, or invalid metadata still requires operator review.
On Windows, verify the process command line, executable path, user, and installation
directory and confirm no Agent or provisioning process for this installation remains.
Do not remove the lock based only on its age or on this diagnostic result.
## Authorized Force-Reprovision Procedure

In catastrophic scenarios where an existing machine's journal was destroyed and the operator has verified that all physical prints are accounted for:

1. **Stop the Agent:**
   ```cmd
   pm2 stop PrintGo_Agent
   ```
2. **Reconcile Queue & Clear Hardware Tray:**
   - Check the physical printer output tray and clear any printed papers.
   - In the PrintGo Admin Dashboard, mark any stuck `PRINTING` jobs for this machine as resolved or canceled.
3. **Execute Authorized Force-Reprovision:**
   ```cmd
   provision_agent.bat --force-reprovision
   ```
   - The operator is presented with a destructive warning and must type `YES` to confirm.
   - Casual `--force` and non-interactive `--confirm` bypasses are strictly rejected.
   - Automatic execution from PM2, setup scripts, CI or OTA updater is blocked.
4. **Restart the Agent:**
   ```cmd
   pm2 start PrintGo_Agent
   ```
