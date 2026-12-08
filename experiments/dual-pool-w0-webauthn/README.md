# JY-CANVAS W0 Windows WebAuthn local harness

This is an isolated Windows-only proof-of-concept. It is not part of the JY-Canvas application.

## Files

- `native_probe.cpp`: calls the Windows WebAuthn Win32 API to register a disposable test credential and request an assertion with PLATFORM + UV REQUIRED.
- `verify/Program.cs`: separate .NET verifier. It parses the public COSE key from the registration attestation object, then independently checks the assertion and runs seven tamper-negative tests.
- No private key export, Credential Manager enumeration, browser cookie access, API keys, providers, or Vault integration.

## Build

Use the GitHub Actions workflow `.github/workflows/dual-pool-w0-windows-build.yml`. The artifact is `dual-pool-w0-windows-tools`.

## Run

In a normal, non-elevated PowerShell window:

```powershell
.\w0_native_probe.exe --info
.\w0_native_probe.exe --rp localhost --origin http://localhost --out evidence\localhost
```

Complete the Windows Hello UI. Copy the one-time challenge printed by the native program. Then run the verifier, supplying the trusted challenge, expected Origin, and expected RP ID independently:

```powershell
.\w0_verify.exe evidence\localhost PASTE_CHALLENGE_FROM_CONSOLE http://localhost localhost
```

The verifier cross-checks the native exported registered credential ID against the ID parsed from the attestation object. It does not trust the observed Origin/RP metadata files written by the probe. The challenge must be copied from the console output. It verifies the signature over authenticatorData || SHA-256(clientDataJSON), checks RP ID hash, type, challenge, Origin, UP/UV, and credential ID, and then rejects seven modified variants.

## RP ID / Origin matrix

The native probe accepts arbitrary `--rp` and `--origin` strings for controlled experiments. Each invocation creates a new credential; use a distinct output directory.

Examples (run each separately and complete Hello if prompted):

```powershell
.\w0_native_probe.exe --rp localhost --origin http://localhost:43121 --out evidence\port43121
.\w0_native_probe.exe --rp localhost --origin http://localhost:43122 --out evidence\port43122
.\w0_native_probe.exe --rp localhost --origin http://127.0.0.1 --out evidence\ip-origin
.\w0_native_probe.exe --rp localhost --origin http://127.0.0.1 --out evidence\host-rp-mismatch
.\w0_native_probe.exe --rp localhost --origin https://example.invalid --out evidence\forged-origin
.\w0_native_probe.exe --rp 127.0.0.1 --origin http://127.0.0.1 --out evidence\ip-rp
```

For every run, pass the operator's expected trusted Origin and RP ID to the verifier, not values copied from `requested-origin.txt` or `requested-rp-id.txt`. A forged/mismatched Origin should fail against the fixed policy value (for example `http://localhost`). API acceptance and verifier outcome are separate observations.

This harness changes the clientData Origin string; it does not start an HTTP listener or emulate a browser. Standard browser WebAuthn rules and Win32 native API behavior must be recorded separately.

## Important

- A successful native API call is not proof that the authenticator is Windows Hello, nor proof that the caller-supplied Origin came from a trusted browser.
- `--info` is a noninteractive runner smoke test; it does not display Hello UI.
- User cancellation or API errors exit non-zero and must be recorded as failure/cancel, never success.
- The registration uses attestation conveyance NONE. The public key is extracted from the attestation object; no private key is exported.
- The test credential is disposable and belongs only to the RP ID used in this experiment.
