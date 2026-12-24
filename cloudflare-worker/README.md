# Shared Chutki Worker

This is the version-controlled development copy of the production `chutki-api` Worker. It is not deployed automatically. Production changes require explicit deployment approval and compatibility review. The Worker keeps the shared D1 binding pointed at `chutki-production`.

## Product image storage (private R2 with D1 fallback)

The Store Android app continues uploading gallery selections to `POST /api/store/images`. The endpoint contract is unchanged, so the existing Store app does not need a new APK for this storage change.

New JPEG, PNG, and WebP product images (compressed to 512 KB or less) are stored in the private `chutki-media` R2 bucket through the Worker's `MEDIA` binding. Uploads still require an authenticated, active, approved Store account. The Worker serves published product photos from `GET /api/product-images/{key}`; the bucket itself is not publicly exposed.

Existing product-image records and URLs are not migrated or rewritten. If an image is not found in R2, the Worker checks the legacy `product_images` D1 BLOB table, so older catalog images continue to work. The Store save path and Customer catalog `imageUrl` response remain unchanged.
