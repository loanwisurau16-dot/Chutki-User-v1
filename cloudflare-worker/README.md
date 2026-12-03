# Shared Chutki Worker

This is a version-controlled development copy of the current production `chutki-api` Worker source. It is not deployed automatically. Keep the shared D1 binding pointed at `chutki-production` only after explicit deployment approval and compatibility review.

## Product image storage (D1-only; no R2)

The Store Android app uploads gallery selections to `POST /api/store/images`.
The shared Worker stores each compressed image as a BLOB in the same D1 database
used by the catalog, then serves it from `GET /api/product-images/{key}`.

No R2 bucket or R2 Worker binding is required. The image table is initialized automatically on first upload or read. The Worker lazily creates the
`product_images` table with `CREATE TABLE IF NOT EXISTS`; this does not modify
existing product/order records. Uploads require an authenticated, active and
approved Store account and accept JPEG, PNG, or WebP up to 512 KB after compression.
The Android Store app currently resizes gallery images to 450 px and JPEG quality
82, which is intended to keep uploads small.

The upload route returns a stable HTTPS image URL. The existing Store product save
path persists that URL in `products.image_key`; Customer bootstrap projects it as
each product's `imageUrl`. D1 storage is convenient for this low-volume fallback,
but is less suitable than object storage for a large product-photo catalogue.
