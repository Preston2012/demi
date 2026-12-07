# Demiurge Installation Handover

This document records the handover of a Demiurge engine deployment from the service provider to the client.

## Parties

- **Client:** {{CLIENT_NAME}} ({{CLIENT_EMAIL}})
- **Service Provider:** {{SERVICE_PROVIDER}} ({{SERVICE_PROVIDER_EMAIL}})

## Deployment details

- **Hostname:** {{HOSTNAME}}
- **IP address:** {{HOST_IP}}
- **Datacenter:** {{DATACENTER}}
- **Install date:** {{INSTALL_DATE}}
- **Engine version:** {{ENGINE_VERSION}}

## Cryptographic fingerprints

These confirm the keys on the running host are the keys that were generated at install time and bundled into the recovery file you hold.

{{KEY_FINGERPRINTS}}

To verify, run on the host:

```
sudo demiurge-recover --bundle /path/to/your-recovery-bundle
```

The fingerprints in the output must match the ones above.

## What you own

- The host (rented from {{DATACENTER}} in your name and billed to your card)
- The master keys (live in `/etc/demiurge/keys/`, owned by the `demiurge` service user)
- The encrypted databases (live in `/var/lib/demiurge/`)
- The recovery bundle (location you chose at install)
- The audit log (hash-chained, tamper-evident)

## What the service provider has access to

- An SSH account named **{{OPS_ACCOUNT}}** on this host
- Sudo rights for specific maintenance operations (system updates, service restarts, log inspection)
- NO read access to the keys directory by procedural commitment
- NO knowledge of your recovery passphrase

If the service provider sudoes to access the keys directory, the audit log records the event. You can review by running on the host:

```
sudo demiurge audit --filter sudo --since 2025-01-01
```

## How to revoke service provider access

```
sudo nano /home/{{OPS_ACCOUNT}}/.ssh/authorized_keys
# Delete the service provider's public key (you will recognize it; it is the only entry there).
```

After this change, the service provider can no longer reach the host. You retain full control.

## Your responsibilities

- Keep the recovery passphrase in a place you trust
- Notify the service provider if you want changes or want to end the engagement
- Notice if your hosting bill changes unexpectedly

## Service provider responsibilities

- Keep the engine software updated
- Notify you of any security incident affecting hosts like yours
- Never access the keys directory

## Signatures

This document was generated automatically on {{INSTALL_DATE}}. Both parties should sign a printed copy and each keep one.

Client signature: __________________________ Date: ___________

Service provider signature: __________________________ Date: ___________

Recovery passphrase location (filled in by client only, in your copy):
__________________________________________________________________
