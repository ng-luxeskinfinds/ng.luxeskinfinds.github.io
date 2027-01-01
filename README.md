# ng.luxeskinfinds.github.io

## How to add a product

Edit `data/catalog.json`, add one object with the ASIN and the site's custom fields (`cat`, `concern`, `time`, `gift`, `valentine`, `tag`, `note`, and optional `link`), then commit the change. The scheduled workflow will merge official Creators API fields into `data/products.json`. The ASIN is required for automatic title, image, price and availability enrichment; leave `asin` empty for a manual-only catalog entry.

## How to set the secrets

In the GitHub repository, open **Settings > Secrets and variables > Actions**, then add these repository secrets:

- `AMAZON_CREATORS_CLIENT_ID`
- `AMAZON_CREATORS_CLIENT_SECRET`
- `AMAZON_PARTNER_TAG`

Never put these values in `catalog.json`, `products.json`, `index.html`, or commit history. The refresh workflow runs every 12 hours and can also be started manually from the Actions tab.