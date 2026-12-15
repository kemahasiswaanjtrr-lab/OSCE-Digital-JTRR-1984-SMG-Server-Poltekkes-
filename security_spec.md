# Security Specification & Payload-First TDD — OSCE Digital Terpusat

## 1. Data Invariants
1. **Admin-Only Cloud Persistence (Zero PII Leak)**: Seluruh data peserta (`students`), penguji (`examiners`), bank soal (`questions`), kelompok (`groups`), plotting (`plotting`), nilai (`scores`), notifikasi (`notifications`), jadwal (`examDate`, `sessionNumber`, `enabledSessions`), dan konfigurasi stase (`prodiConfigs` & `stations`) hanya dapat dibaca dan dimodifikasi oleh Admin terverifikasi (`email_verified == true` + terdaftar di `admins/{uid}` atau email admin institusi `m.erfansyah93@gmail.com` / `muhammaderfansyah@poltekkes-smg.ac.id` / `kemahasiswaan.jtrr@gmail.com`). Admin institusi berbagi akses baca dan pembaruan dokumen lintas akun admin tanpa mengubah `ownerId` pembuat asli.
2. **Master Gate Relational Integrity**: Dokumen subkoleksi `prodiConfigs/{prodiId}/stations/{stationId}` tidak boleh dibuat tanpa dokumen induk `prodiConfigs/{prodiId}` (`existsAfter`), dan `station.prodiId` wajib sama dengan `{prodiId}`.
3. **Mandatory Aspect 6 Invariant**: Pada `stations` dan `questions`, daftar `activeAspects` wajib bertipe list berukuran `1..6` dan selalu memuat elemen `6` (Sikap Profesional).
4. **Immutable Identity & Server Time**: `id`, `ownerId`, dan `createdAt` tidak dapat diubah saat `update`. Setiap `create` dan `update` wajib menggunakan `request.time` dari server (`createdAt == request.time`, `updatedAt == request.time`).
5. **No Secret Storage in Firestore**: Tidak ada `pinHash`, `pinSalt`, atau kredensial rahasia yang disimpan atau diekspos di koleksi Firestore.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Unauthenticated Write**: Mengirim `create` ke `/questions/q1` tanpa `request.auth` -> `PERMISSION_DENIED`.
2. **Email Spoofing (Unverified Email)**: Login dengan `email == 'muhammaderfansyah@poltekkes-smg.ac.id'` tetapi `email_verified: false` -> `PERMISSION_DENIED`.
3. **Non-Admin Student Read (PII Leak)**: User biasa (`email: 'mahasiswa@example.com'`, `email_verified: true`) mencoba `get` atau `list` ke `/students` -> `PERMISSION_DENIED`.
4. **Privilege Escalation on `/admins/{uid}`**: User non-admin mencoba membuat dokumen `/admins/{uid}` untuk mengangkat dirinya menjadi admin -> `PERMISSION_DENIED`.
5. **Shadow / Ghost Field Injection**: Admin mengirim dokumen `students/s1` dengan field tambahan `isBypass: true` -> ditolak oleh `keys().hasOnly(...)` -> `PERMISSION_DENIED`.
6. **ID Poisoning (>128 chars / Invalid Chars)**: Mengirim `studentId` berupa string 200 karakter atau mengandung `::` / `/` -> ditolak oleh `isValidId()` -> `PERMISSION_DENIED`.
7. **Client-Forged Timestamp**: Mengirim `createdAt: "2020-01-01T00:00:00Z"` alih-alih `serverTimestamp()` (`request.time`) -> `PERMISSION_DENIED`.
8. **Missing Mandatory Aspect 6**: Admin mengirim `questions/q1` dengan `activeAspects: [1, 3, 4]` (tanpa Aspek 6) -> `PERMISSION_DENIED`.
9. **Oversized Array / String Exhaustion**: Mengirim `scenario` 25.000 karakter (melebihi batas `8000`) atau `tasks` berisi 50 item (melebihi batas `30`) -> `PERMISSION_DENIED`.
10. **Orphaned Subcollection Station**: Membuat `/prodiConfigs/radiologi/stations/st1` tanpa parent `/prodiConfigs/radiologi`, atau dengan `prodiId: 'trp'` -> `PERMISSION_DENIED`.
11. **Immutable `createdAt` Tampering on Update**: Melakukan `update` pada `/scores/sc1` sambil mencoba memalsukan `createdAt` atau `ownerId` -> `PERMISSION_DENIED`.
12. **Type Poisoning on Update**: Mengubah `passingGrade` pada `/prodiConfigs/radiologi` menjadi string `"75"` atau `150` -> ditolak oleh `isValidProdiConfig(incoming())` -> `PERMISSION_DENIED`.
