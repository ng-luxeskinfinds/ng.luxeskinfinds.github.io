import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

const CATALOG_PATH = new URL("../data/catalog.json", import.meta.url);
const PRODUCTS_PATH = new URL("../data/products.json", import.meta.url);
const COMMISSION_PATH = new URL("../data/commission-rates.json", import.meta.url);
const CANDIDATES_PATH = new URL("../data/candidates.json", import.meta.url);

const MARKETPLACE = "www.amazon.com";
const CURRENCY = "USD";
const LANGUAGE = "en_US";

// VERIFY against Creators API docs: exact OAuth host and token path can change.
const TOKEN_ENDPOINT = "https://creatorsapi.amazon/auth/o2/token";
// VERIFY against Creators API docs: exact REST base path and operation route.
const GET_ITEMS_ENDPOINT = "https://creatorsapi.amazon/v1/getItems";
// VERIFY against Creators API docs: exact REST base path and operation route.
const SEARCH_ITEMS_ENDPOINT = "https://creatorsapi.amazon/v1/searchItems";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const asArray = value => Array.isArray(value) ? value : [];
const hasText = value => typeof value === "string" && value.trim().length > 0;

async function readJson(url, fallback) {
  try {
    return JSON.parse(await readFile(url, "utf8"));
  } catch {
    return fallback;
  }
}

async function getToken(clientId, clientSecret) {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret
  });
  const response = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`OAuth token request failed (${response.status}): ${text}`);
  }
  const json = await response.json();
  if (!json.access_token) throw new Error("OAuth response did not contain an access_token");
  return json.access_token;
}

function eligibilityError(payload) {
  const text = JSON.stringify(payload).toLowerCase();
  return /associatenoteligible|noteligible|associate.*eligible|invalidpartner/.test(text);
}

async function creatorsRequest(url, token, body) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    const text = await response.text();
    let payload = {};
    try { payload = text ? JSON.parse(text) : {}; } catch { payload = { raw: text }; }
    if (eligibilityError(payload)) return { eligibility: true, payload };
    if (response.ok) return { ok: true, payload };
    if ([429, 500, 502, 503, 504].includes(response.status) && attempt < 4) {
      const delay = 1000 * (2 ** attempt);
      console.warn(`Creators API ${response.status}; retrying in ${delay}ms`);
      await sleep(delay);
      continue;
    }
    throw new Error(`Creators API request failed (${response.status}): ${text}`);
  }
  throw new Error("Creators API retries exhausted");
}

function addTag(url, partnerTag) {
  if (!hasText(url)) return "";
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("tag", partnerTag);
    return parsed.toString();
  } catch {
    return url;
  }
}

function getOffer(item) {
  return item?.OffersV2?.Listings?.[0] || item?.Offers?.Listings?.[0] || item?.Offers?.Offers?.[0] || null;
}

function priceFrom(item) {
  const offer = getOffer(item);
  const price = offer?.Price?.DisplayAmount
    || offer?.Price?.FormattedPrice
    || item?.OffersV2?.Listings?.[0]?.Price?.Amount;
  const amount = offer?.Price?.Amount ?? item?.OffersV2?.Listings?.[0]?.Price?.Amount;
  return { display: hasText(price) ? String(price) : (typeof amount === "number" ? `$${amount.toFixed(2)}` : ""), amount };
}

function savingsFrom(item) {
  const offer = getOffer(item);
  const saving = offer?.SavingBasis || offer?.Savings || item?.OffersV2?.Listings?.[0]?.SavingBasis;
  const percent = offer?.PercentageSaved ?? saving?.PercentageSaved;
  const amount = saving?.Amount ?? saving?.AmountValue ?? saving?.DisplayAmount;
  return {
    amount: amount == null ? "" : (typeof amount === "number" ? `$${amount.toFixed(2)}` : String(amount)),
    percent: typeof percent === "number" ? percent : ""
  };
}

function normalizeItem(item, catalogEntry, partnerTag, fetchedAt) {
  const title = item?.ItemInfo?.Title?.DisplayValue || catalogEntry.title || "";
  const brand = item?.ItemInfo?.ByLineInfo?.Brand?.DisplayValue || catalogEntry.brand || "";
  const images = item?.Images?.Primary || item?.Images?.Variants?.[0] || {};
  const image = {
    large: hasText(images.Large?.URL) ? images.Large.URL : "",
    medium: hasText(images.Medium?.URL) ? images.Medium.URL : ""
  };
  const price = priceFrom(item);
  const savings = savingsFrom(item);
  const features = asArray(item?.ItemInfo?.Features?.DisplayValues).slice(0, 3);
  const browse = item?.BrowseNodeInfo?.BrowseNodes?.[0];
  const category = browse?.DisplayName || browse?.Ancestor?.DisplayName || catalogEntry.category || "";
  const availability = item?.OffersV2?.Listings?.[0]?.Availability?.Type
    || item?.OffersV2?.Listings?.[0]?.Availability?.Message
    || item?.Availability?.Message
    || "";
  const detailPageURL = addTag(item?.DetailPageURL || catalogEntry.link || "", partnerTag);
  return {
    ...catalogEntry,
    title,
    brand,
    image,
    priceDisplay: price.display,
    savingsAmount: savings.amount,
    savingsPercent: savings.percent,
    availability,
    detailPageURL,
    featureBullets: features,
    browseNodeCategory: category,
    fetchedAt
  };
}

async function main() {
  const catalog = await readJson(CATALOG_PATH, []);
  if (!Array.isArray(catalog) || catalog.length === 0) {
    console.log("Catalog is empty; nothing to update.");
    process.exit(0);
  }

  const discoverArgIndex = process.argv.indexOf("--discover");
  const discover = discoverArgIndex >= 0 ? process.argv[discoverArgIndex + 1] : "";
  const clientId = process.env.AMAZON_CREATORS_CLIENT_ID;
  const clientSecret = process.env.AMAZON_CREATORS_CLIENT_SECRET;
  const partnerTag = process.env.AMAZON_PARTNER_TAG;
  if (!clientId || !clientSecret || !partnerTag) {
    console.log("Missing Creators API secrets; manual mode continues.");
    process.exit(0);
  }

  let token;
  try {
    token = await getToken(clientId, clientSecret);
  } catch (error) {
    console.error(error.message);
    process.exit(0);
  }

  const requested = catalog.map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => /^B[A-Z0-9]{9}$/.test(entry.asin || ""));
  const fetchedAt = new Date().toISOString();
  const itemMap = new Map();
  let eligibility = false;

  for (let i = 0; i < requested.length; i += 10) {
    const batch = requested.slice(i, i + 10);
    try {
      const result = await creatorsRequest(GET_ITEMS_ENDPOINT, token, {
        itemIds: batch.map(({ entry }) => entry.asin),
        itemIdType: "ASIN",
        marketplace: MARKETPLACE,
        partnerTag,
        currencyOfPreference: CURRENCY,
        languagesOfPreference: [LANGUAGE],
        resources: [
          "Images.Primary.Large",
          "Images.Primary.Medium",
          "ItemInfo.Title",
          "ItemInfo.ByLineInfo",
          "ItemInfo.Features",
          "OffersV2.Listings.Price",
          "OffersV2.Listings.SavingBasis",
          "OffersV2.Listings.Availability",
          "BrowseNodeInfo.BrowseNodes"
        ]
      });
      if (result.eligibility) {
        eligibility = true;
        break;
      }
      const items = asArray(result.payload?.ItemsResult?.Items).length
        ? result.payload.ItemsResult.Items
        : asArray(result.payload?.items);
      for (const item of items) {
        const asin = item?.ASIN || item?.asin;
        if (asin) itemMap.set(asin, item);
      }
    } catch (error) {
      console.error(error.message);
    }
  }

  if (eligibility) {
    console.error("Eligibility error (for example, AssociateNotEligible). Leaving existing product data untouched.");
    process.exit(0);
  }

  let merged = catalog.map(entry => {
    if (!/^B[A-Z0-9]{9}$/.test(entry.asin || "") || !itemMap.has(entry.asin)) {
      return {
        ...entry,
        title: entry.title || "",
        brand: entry.brand || "",
        image: { large: "", medium: "" },
        priceDisplay: "",
        savingsAmount: "",
        savingsPercent: "",
        availability: "",
        detailPageURL: addTag(entry.link || "", partnerTag),
        featureBullets: [],
        browseNodeCategory: "",
        fetchedAt: ""
      };
    }
    return normalizeItem(itemMap.get(entry.asin), entry, partnerTag, fetchedAt);
  });

  if (existsSync(PRODUCTS_PATH) && merged.every(entry => entry.fetchedAt === "")) {
    const existing = await readJson(PRODUCTS_PATH, null);
    if (existing && Array.isArray(existing) && existing.length > 0) {
      console.log("No ASIN data was returned; preserving existing products.json.");
      merged = existing;
    }
  }

  const oldText = existsSync(PRODUCTS_PATH) ? await readFile(PRODUCTS_PATH, "utf8") : "";
  const newText = JSON.stringify(merged, null, 2) + "\n";
  if (oldText !== newText) {
    await writeFile(PRODUCTS_PATH, newText);
    console.log(`Updated ${PRODUCTS_PATH.pathname}`);
  } else {
    console.log("products.json unchanged.");
  }

  if (discover) {
    const commissions = await readJson(COMMISSION_PATH, {});
    const candidates = [];
    const terms = discover.split(",").map(term => term.trim()).filter(Boolean);
    for (const term of terms) {
      try {
        const result = await creatorsRequest(SEARCH_ITEMS_ENDPOINT, token, {
          keywords: term,
          searchIndex: "Beauty",
          marketplace: MARKETPLACE,
          partnerTag,
          currencyOfPreference: CURRENCY,
          languagesOfPreference: [LANGUAGE],
          itemCount: 10,
          resources: [
            "Images.Primary.Large",
            "Images.Primary.Medium",
            "ItemInfo.Title",
            "ItemInfo.ByLineInfo",
            "ItemInfo.Features",
            "ItemInfo.ProductInfo",
            "OffersV2.Listings.Price",
            "BrowseNodeInfo.BrowseNodes"
          ]
        });
        if (result.eligibility) {
          console.error("Eligibility error while searching. Discovery was skipped.");
          break;
        }
        const items = asArray(result.payload?.SearchResult?.Items).length
          ? result.payload.SearchResult.Items
          : asArray(result.payload?.items);
        for (const item of items) {
          const ratings = item?.ItemInfo?.ProductInfo?.Rating?.RatingValue;
          const reviewCount = item?.ItemInfo?.ProductInfo?.ReviewCount;
          const rating = typeof ratings === "number" ? ratings : Number(ratings);
          const reviews = typeof reviewCount === "number" ? reviewCount : Number(reviewCount);
          if (!Number.isFinite(rating) || rating < 4 || !Number.isFinite(reviews) || reviews < 100) continue;
          const category = item?.BrowseNodeInfo?.BrowseNodes?.[0]?.DisplayName || "Beauty";
          const rate = typeof commissions[category] === "number" ? commissions[category] : 0.03;
          const price = priceFrom(item);
          if (!price.amount) continue;
          candidates.push({
            asin: item.ASIN,
            title: item?.ItemInfo?.Title?.DisplayValue || "",
            brand: item?.ItemInfo?.ByLineInfo?.Brand?.DisplayValue || "",
            image: {
              large: item?.Images?.Primary?.Large?.URL || "",
              medium: item?.Images?.Primary?.Medium?.URL || ""
            },
            priceDisplay: price.display,
            rating,
            reviewCount: reviews,
            browseNodeCategory: category,
            estimatedCommissionRate: rate,
            estimatedCommissionValue: Number((price.amount * rate).toFixed(2)),
            detailPageURL: addTag(item.DetailPageURL || "", partnerTag),
            discoveredAt: new Date().toISOString()
          });
        }
      } catch (error) {
        console.error(`Search failed for "${term}": ${error.message}`);
      }
    }
    candidates.sort((a, b) => b.estimatedCommissionValue - a.estimatedCommissionValue);
    await writeFile(CANDIDATES_PATH, JSON.stringify(candidates, null, 2) + "\n");
  }
}

main().catch(error => {
  console.error(error);
  process.exit(0);
});
