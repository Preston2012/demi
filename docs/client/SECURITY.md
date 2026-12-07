# How Demiurge keeps your data safe

This is a plain-language guide for the person whose data lives in Demiurge. You
do not need to be a security expert to read it. If you ever show it to a lawyer
or a security-minded friend, it should hold up.

## What is encrypted

Your data lives in an encrypted database on your own server. "Encrypted" means
that without the right key file, the database is unreadable noise.

On top of that, individual sensitive items get a second layer of encryption.
Things like passwords, account numbers, credit card numbers, and recovery codes
are wrapped a second time, so even inside the database they are extra protected.

## Who can decrypt it

Only software running on your server, with access to your key files, can decrypt
your data. The key files live in a locked-down folder owned by a dedicated
account on the server.

When the engine talks to a cloud AI service to answer a general question, that
cloud service never sees your sensitive items. It sees a placeholder like
`[SECRET:abc123]` instead of the real value. The real value never leaves your
server in readable form.

## What your service provider can see

If you have a service provider helping run the server, they can see what software
is running, because that is part of keeping it healthy. They cannot see your
encrypted data unless they go out of their way to reach into the key folder, and
if they did that, it would show up in the audit log.

The system is built so they do not need to touch your keys to do their job. Your
handover document spells out exactly what they can and cannot access, and gives
you commands to check for yourself.

## What happens if you lose your passphrase

Your data is gone. We mean that literally.

Your recovery passphrase is like the seed phrase for a Bitcoin wallet. If you
forget it and you also lose the server, there is no back door, no reset link, and
no support line that can recover your data. This is not a limitation we failed to
fix. It is the same property that protects you if your server is ever stolen.

Keep your passphrase somewhere safe and separate from the server: a password
manager, or written down in a fire safe. Never store it on the server itself.

## What happens if the server is stolen

The thief gets an encrypted disk they cannot read. Without your key files and
your passphrase, the data is just noise. Your information stays safe.

## What this does not protect against

If an attacker gets full administrator control of your server while it is running,
for example by exploiting a software bug, they can read your data the same way the
engine does. We harden the server against this with standard protections, but no
software can make it completely impossible.

For the highest-assurance needs, there are stronger options such as hardware
security modules and full-disk encryption that opens only at boot with a
hardware key. If your situation calls for that level, ask us.

## Your responsibilities

- Keep your recovery passphrase somewhere safe, off the server.
- Notice if your monthly hosting bill changes unexpectedly.
- Tell us if you ever want to change or end our access.

## Our responsibilities

- Keep the server software updated.
- Tell you about any security incident that affects servers like yours.
- Never access your keys folder.

---

## For the technically curious

This optional section adds detail for readers who want it. You can skip it.

- The database files are encrypted with ChaCha20-Poly1305 through the SQLite multiple-ciphers library (not the SQLCipher file format). An attacker with the disk image
  cannot read them without the key file.
- Individual secrets get a second layer using a hybrid post-quantum scheme
  (ML-KEM-768 combined with a classical cipher), so intercepted secrets stay
  protected even against a future quantum computer.
- The recovery bundle that holds your keys is encrypted with a key derived from
  your passphrase using scrypt at strong parameters. A short, guessable
  passphrase weakens this; four or more random words from the EFF wordlist gives
  comfortable protection against brute force.
- The audit log is hash-chained, so any tampering with past entries is
  detectable.
- Honest gaps: a live-host root compromise and hardware or hypervisor exploits
  are outside what encryption alone defends. Those are addressed by host
  hardening and, for clients who need it, hardware-backed key storage.
