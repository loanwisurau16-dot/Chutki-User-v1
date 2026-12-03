# Shared Chutki Worker

This is a version-controlled development copy of the current production `chutki-api` Worker source. It is not deployed automatically. Keep the shared D1 binding pointed at `chutki-production` only after explicit deployment approval and compatibility review.

## Product image storage

The Store Android app uploads gallery selections to `POST /api/store/images`.
The shared Worker now implements that authenticated route and serves product images
from `GET /api/product-images/{key}`.

Before deploying this Worker change, enable R2 in the Cloudflare account and create
a bucket (suggested name: `chutki-product-images`). Add an R2 binding to the existing
`chutki-api` Worker with the exact binding name `PRODUCT_IMAGES` and point it to
that bucket. Keep the bucket private; the Worker serves catalog images through the
public read-only image route. Do not store image binaries/base64 in D1.

The upload route accepts JPEG, PNG, or WebP images up to 1 MB, validates an active
approved Store account, writes a store-scoped object key, and returns an HTTPS image
URL. The existing Store product save path persists that URL in `products.image_key`;
Customer bootstrap projects it as each product's `imageUrl`.

Until R2 is enabled and the `PRODUCT_IMAGES` binding is configured, the upload
route intentionally returns `503 IMAGE_STORAGE_NOT_CONFIGURED`. The Worker source
change is not deployed automatically by GitHub.
