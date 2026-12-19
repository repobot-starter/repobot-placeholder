-- Storage kernel: the MEDIA admission profile (images, audio and video at
-- 1 GiB) for photo and video apps and server-side renders filed with the
-- streamed write (StorageService.writeFileStream). Matches
-- src/Data/Storage/Upload.ts exactly. Existing rows keep their profile.
--
-- Drift-neutral for projects that take this kernel by refresh only (their
-- Upload.ts still lists DEFAULT and DRIVE until `spaceboy kernel upgrade`):
-- the constraint keeps its name, and drizzle-kit compares CHECKs by name, so
-- their drift check passes against either model. Pinned in CI by
-- scripts/refresh-drift-check.sh. Never rename this constraint.

ALTER TABLE uploads DROP CONSTRAINT uploads_profile_check;
ALTER TABLE uploads
    ADD CONSTRAINT uploads_profile_check CHECK (profile IN ('DEFAULT', 'DRIVE', 'MEDIA'));
