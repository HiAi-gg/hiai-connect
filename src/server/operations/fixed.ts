import type { AppConfig } from "../config.js";
import type { BoundResources, CredentialBlob } from "../db/types.js";
import { HttpError } from "../errors.js";
import {
  type AttemptFence,
  classifyHttpStatus,
  type OutboundRequest,
  sendWithRetry,
  type UpstreamResponse,
} from "../http/transport.js";
import {
  GA4_ADMIN_ORIGIN,
  GA4_DATA_ORIGIN,
  GOOGLE_ADS_ORIGIN,
  GOOGLE_ADS_VERSION,
  HIKER_ORIGIN,
  SOCIAVAULT_ORIGIN,
  TELEGRAM_ORIGIN,
  X_API_ORIGIN,
  YOUTUBE_ORIGIN,
} from "../providers/catalog.js";
import { sanitizePublic } from "../redact.js";
import { BLUESKY_OPERATIONS, executeBluesky, isBlueskyOperation } from "./bluesky.js";
import { intelligenceRequest, keywordDenial, MI_OPS } from "./intelligence.js";
import { REST_OPERATIONS, restOperation, restRequest } from "./rest.js";
import {
  executeSocial,
  executeTelegramMedia,
  isSocialOperation,
  isTelegramMedia,
  type SocialDeps,
  socialWriteScope,
} from "./social-exec.js";

const ADS = `${GOOGLE_ADS_ORIGIN}/${GOOGLE_ADS_VERSION}`;

const WRITE_SCOPE: Record<string, string> = {
  "google_ads.create_campaign_budget": "operations.execute:ads.write",
  "google_ads.create_search_campaign": "operations.execute:ads.write",
  "google_ads.create_ad_group": "operations.execute:ads.write",
  "google_ads.create_keywords": "operations.execute:ads.write",
  "google_ads.create_responsive_search_ad": "operations.execute:ads.write",
  "google_ads.update_campaign_status": "operations.execute:ads.write",
  "google_ads.add_campaign_geo_targets": "operations.execute:ads.write",
  "google_ads.remove_campaign_geo_targets": "operations.execute:ads.write",
  "google_ads.update_ad_group_status": "operations.execute:ads.write",
  "google_ads.add_campaign_language_targets": "operations.execute:ads.write",
  "google_ads.add_negative_keywords": "operations.execute:ads.write",
  "google_ads.remove_campaign_negative_keywords": "operations.execute:ads.write",
  "google_ads.set_bidding_strategy": "operations.execute:ads.write",
  "google_ads.add_campaign_callout_assets": "operations.execute:ads.write",
  "google_ads.remove_campaign_callout_assets": "operations.execute:ads.write",
  "google_ads.add_campaign_sitelink_assets": "operations.execute:ads.write",
  "ga4.create_property": "operations.execute:ga4.write",
  "ga4.create_data_stream": "operations.execute:ga4.write",
  "x.publish_tweet": "operations.execute:publish",
  "telegram.send_message": "operations.execute:publish",
  "telegram.send_photo": "operations.execute:publish",
  "telegram.send_media": "operations.execute:publish",
  "telegram.send_media_group": "operations.execute:publish",
};

const PROVIDER_OF: Record<string, string> = {};
for (const name of Object.keys(WRITE_SCOPE)) PROVIDER_OF[name] = name.split(".")[0] ?? "";
for (const name of [
  "google_ads.list_accounts",
  "google_ads.execute_gaql_query",
  "google_ads.get_campaign_performance",
  "google_ads.get_ad_performance",
  "google_ads.run_gaql",
  "google_ads.get_ad_creatives",
  "google_ads.get_account_currency",
  "google_ads.get_image_assets",
  "google_ads.download_image_asset",
  "google_ads.get_asset_usage",
  "google_ads.analyze_image_assets",
  "google_ads.list_resources",
  "google_ads.list_accessible_customers",
  "google_ads.search",
  "google_ads.get_resource_metadata",
]) {
  PROVIDER_OF[name] = "google_ads";
}
for (const name of [
  "ga4.run_report",
  "ga4.run_realtime_report",
  "ga4.run_funnel_report",
  "ga4.run_conversions_report",
  "ga4.get_account_summaries",
  "ga4.get_property_details",
  "ga4.list_google_ads_links",
  "ga4.list_property_annotations",
  "ga4.get_custom_dimensions_and_metrics",
]) {
  PROVIDER_OF[name] = "ga4";
}
PROVIDER_OF["x.public_metrics"] = "x";
for (const [name, provider] of Object.entries({
  "instagram.profile": "instagram",
  "instagram.media_insights": "instagram",
  "instagram.publish": "instagram",
  "facebook.profile": "facebook",
  "facebook.publish_feed": "facebook",
  "linkedin.profile": "linkedin",
  "linkedin.social_actions": "linkedin",
  "linkedin.ugc_post": "linkedin",
  "threads.profile": "threads",
  "threads.publish": "threads",
  "pinterest.profile": "pinterest",
  "pinterest.list_boards": "pinterest",
  "pinterest.create_pin": "pinterest",
  "tiktok.profile": "tiktok",
  "tiktok.publish_status": "tiktok",
  "tiktok.publish_init": "tiktok",
  "youtube.channel": "youtube",
  "youtube.upload_status": "youtube",
  "youtube.upload": "youtube",
  "youtube.set_thumbnail": "youtube",
  "x.tweet_metrics": "x",
  "x.upload_media": "x",
})) {
  PROVIDER_OF[name] = provider;
  const scope = socialWriteScope(name);
  if (scope) WRITE_SCOPE[name] = scope;
}
PROVIDER_OF["sociavault.credits"] = "sociavault";
PROVIDER_OF["sociavault.twitter_search"] = "sociavault";
PROVIDER_OF["sociavault.tiktok_search"] = "sociavault";
PROVIDER_OF["sociavault.reddit_search"] = "sociavault";
PROVIDER_OF["hikerapi.hashtag_top"] = "hikerapi";
PROVIDER_OF["youtube_data.search"] = "youtube_data";

for (const op of MI_OPS) PROVIDER_OF[op] = "google";
for (const op of BLUESKY_OPERATIONS) PROVIDER_OF[op] = "bluesky";
WRITE_SCOPE["bluesky.publish"] = "operations.execute:publish";
for (const op of REST_OPERATIONS) {
  const found = restOperation(op);
  if (!found) continue;
  PROVIDER_OF[op] = found.provider;
  if (op === "devto.article.publish") WRITE_SCOPE[op] = "operations.execute:publish";
  else if (found.operation.access !== "read") WRITE_SCOPE[op] = "operations.execute:write";
}
export const PROVIDERS = [...new Set(Object.values(PROVIDER_OF))];
export const COVERAGE_EXECUTABLE = Object.keys(PROVIDER_OF);

export function isFixedOperation(name: string): boolean {
  return Object.hasOwn(PROVIDER_OF, name);
}

export function fixedProvider(name: string): string | null {
  return PROVIDER_OF[name] ?? null;
}

export function writeScopeFor(name: string): string | null {
  return WRITE_SCOPE[name] ?? socialWriteScope(name);
}

export function operationsForProvider(provider: string): string[] {
  return COVERAGE_EXECUTABLE.filter((name) => PROVIDER_OF[name] === provider);
}

function buildRequests(input: {
  operation: string;
  payload: Record<string, unknown>;
  bound: BoundResources;
  credential: CredentialBlob;
  config: AppConfig;
}): OutboundRequest[] {
  const operation = input.operation;
  const payload = input.payload;
  if (restOperation(operation)) return [restRequest(input)];
  if (MI_OPS.some((op) => op === operation)) return [intelligenceRequest(input)];
  if (operation.startsWith("google_ads.")) return googleAds(operation, payload, input);
  if (operation.startsWith("ga4.")) return ga4(operation, payload, input);
  if (operation === "x.public_metrics" || operation === "x.publish_tweet") {
    return xCalls(operation, payload, input);
  }
  if (operation === "telegram.send_message") return [telegram(payload, input)];
  if (operation.startsWith("sociavault.")) return [sociavault(operation, payload, input)];
  if (operation === "hikerapi.hashtag_top") return hiker(payload, input);
  if (operation === "youtube_data.search") return [youtube(payload, input)];
  throw new HttpError(404, "unknown_operation");
}

function googleAds(
  operation: string,
  payload: Record<string, unknown>,
  input: {
    bound: BoundResources;
    credential: CredentialBlob;
    config: AppConfig;
  },
): OutboundRequest[] {
  const customer = customerOf(input.bound, payload);
  const headers = adsHeaders(input.credential, input.bound);
  const timeoutMs = input.config.upstreamTimeoutMs;
  const search = (query: string): OutboundRequest =>
    adsPost(customer, "googleAds:search", { query }, headers, timeoutMs);
  if (
    operation === "google_ads.list_accounts" ||
    operation === "google_ads.list_accessible_customers"
  ) {
    rejectUnknown(payload, ["customerId"]);
    return [
      {
        url: `${ADS}/customers:listAccessibleCustomers`,
        method: "GET",
        headers,
        timeoutMs,
        allowedHosts: [new URL(GOOGLE_ADS_ORIGIN).host],
      },
    ];
  }
  if (operation === "google_ads.execute_gaql_query" || operation === "google_ads.run_gaql") {
    rejectUnknown(payload, ["customerId", "query"]);
    const query = requireText(payload, "query", 4000);
    assertGaql(query, customer);
    return [search(query)];
  }
  if (operation === "google_ads.get_campaign_performance") {
    rejectUnknown(payload, ["customerId", "days"]);
    return [search(performanceQuery("campaign", daysOf(payload)))];
  }
  if (operation === "google_ads.get_ad_performance") {
    rejectUnknown(payload, ["customerId", "days"]);
    return [search(performanceQuery("ad_group_ad", daysOf(payload)))];
  }
  if (operation === "google_ads.get_ad_creatives") {
    rejectUnknown(payload, ["customerId"]);
    return [
      search(
        "SELECT ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.status FROM ad_group_ad LIMIT 50",
      ),
    ];
  }
  if (operation === "google_ads.get_account_currency") {
    rejectUnknown(payload, ["customerId"]);
    return [
      search(
        "SELECT customer.id, customer.currency_code, customer.time_zone FROM customer LIMIT 1",
      ),
    ];
  }
  if (
    operation === "google_ads.get_image_assets" ||
    operation === "google_ads.analyze_image_assets"
  ) {
    rejectUnknown(payload, ["customerId"]);
    return [
      search(
        "SELECT asset.id, asset.name, asset.type FROM asset WHERE asset.type = 'IMAGE' LIMIT 50",
      ),
    ];
  }
  if (operation === "google_ads.download_image_asset") {
    rejectUnknown(payload, ["customerId", "assetId"]);
    const assetId = digits(payload, "assetId");
    return [
      search(
        `SELECT asset.id, asset.name, asset.image_asset.full_size.url, asset.image_asset.full_size.width_pixels, asset.image_asset.full_size.height_pixels, asset.image_asset.file_size FROM asset WHERE asset.type = 'IMAGE' AND asset.id = ${assetId} LIMIT 1`,
      ),
    ];
  }
  if (operation === "google_ads.get_asset_usage") {
    rejectUnknown(payload, ["customerId"]);
    return [search("SELECT asset.id, asset.name, campaign.id FROM campaign_asset LIMIT 50")];
  }
  if (operation === "google_ads.list_resources") {
    rejectUnknown(payload, ["customerId"]);
    return [
      search(
        "SELECT google_ads_field.name, google_ads_field.category FROM google_ads_field WHERE google_ads_field.category = 'RESOURCE' ORDER BY google_ads_field.name",
      ),
    ];
  }
  if (operation === "google_ads.search") {
    rejectUnknown(payload, [
      "customerId",
      "resource",
      "fields",
      "conditions",
      "orderings",
      "limit",
    ]);
    return [search(structuredSearch(payload, customer))];
  }
  if (operation === "google_ads.get_resource_metadata") {
    rejectUnknown(payload, ["resource"]);
    const resource = ident(payload, "resource");
    return [
      {
        url: `${ADS}/googleAdsFields:search`,
        method: "POST",
        headers,
        body: JSON.stringify({
          query: `SELECT name, selectable, filterable, sortable WHERE name LIKE '${resource}.%'`,
        }),
        timeoutMs,
        allowedHosts: [new URL(GOOGLE_ADS_ORIGIN).host],
      },
    ];
  }
  return [adsWrite(operation, payload, customer, headers, timeoutMs)];
}

function adsWrite(
  operation: string,
  payload: Record<string, unknown>,
  customer: string,
  headers: Record<string, string>,
  timeoutMs: number,
): OutboundRequest {
  if (operation === "google_ads.create_campaign_budget") {
    rejectUnknown(payload, ["customerId", "name", "amountMicros"]);
    const name = requireText(payload, "name", 120);
    const amount = positiveInt(payload, "amountMicros");
    return adsPost(
      customer,
      "campaignBudgets:mutate",
      {
        operations: [
          { create: { name, amountMicros: String(amount), deliveryMethod: "STANDARD" } },
        ],
      },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.create_search_campaign") {
    rejectUnknown(payload, [
      "customerId",
      "name",
      "budgetResourceName",
      "targetGoogleSearch",
      "targetSearchNetwork",
      "targetContentNetwork",
    ]);
    const name = requireText(payload, "name", 120);
    const budget = resourceOf(customer, payload, "budgetResourceName", "campaignBudgets");
    return adsPost(
      customer,
      "campaigns:mutate",
      {
        operations: [
          {
            create: {
              name,
              status: "PAUSED",
              advertisingChannelType: "SEARCH",
              campaignBudget: budget,
              manualCpc: {},
              containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
              networkSettings: {
                targetGoogleSearch: boolOf(payload, "targetGoogleSearch", true),
                targetSearchNetwork: boolOf(payload, "targetSearchNetwork", true),
                targetContentNetwork: boolOf(payload, "targetContentNetwork", false),
                targetPartnerSearchNetwork: false,
              },
            },
          },
        ],
      },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.create_ad_group") {
    rejectUnknown(payload, ["customerId", "campaignResourceName", "name", "cpcBidMicros"]);
    return adsPost(
      customer,
      "adGroups:mutate",
      {
        operations: [
          {
            create: {
              name: requireText(payload, "name", 120),
              campaign: resourceOf(customer, payload, "campaignResourceName", "campaigns"),
              status: "PAUSED",
              cpcBidMicros: String(optionalPositive(payload, "cpcBidMicros") ?? 1_000_000),
            },
          },
        ],
      },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.create_keywords") {
    rejectUnknown(payload, ["customerId", "adGroupResourceName", "keywords", "matchType"]);
    const match = enumOf(payload, "matchType", ["EXACT", "PHRASE", "BROAD"], "EXACT");
    const keywords = splitList(requireText(payload, "keywords", 500), ",");
    return adsPost(
      customer,
      "adGroupCriteria:mutate",
      {
        operations: keywords.map((text) => ({
          create: {
            adGroup: resourceOf(customer, payload, "adGroupResourceName", "adGroups"),
            status: "PAUSED",
            keyword: { text, matchType: match },
          },
        })),
      },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.create_responsive_search_ad") {
    rejectUnknown(payload, [
      "customerId",
      "adGroupResourceName",
      "headlines",
      "descriptions",
      "finalUrl",
    ]);
    const headlines = splitList(requireText(payload, "headlines", 500), "|");
    const descriptions = splitList(requireText(payload, "descriptions", 500), "|");
    if (headlines.length < 3 || headlines.length > 15) throw new HttpError(400, "invalid_payload");
    if (descriptions.length < 2 || descriptions.length > 4)
      throw new HttpError(400, "invalid_payload");
    return adsPost(
      customer,
      "adGroupAds:mutate",
      {
        operations: [
          {
            create: {
              adGroup: resourceOf(customer, payload, "adGroupResourceName", "adGroups"),
              status: "PAUSED",
              ad: {
                finalUrls: [publicHttps(requireText(payload, "finalUrl", 300))],
                responsiveSearchAd: {
                  headlines: headlines.map((text) => ({ text })),
                  descriptions: descriptions.map((text) => ({ text })),
                },
              },
            },
          },
        ],
      },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.update_campaign_status") {
    rejectUnknown(payload, ["customerId", "campaignId", "status"]);
    const status = requireText(payload, "status", 16).toUpperCase();
    if (status !== "PAUSED") throw new HttpError(403, "policy_write_disabled");
    const campaignId = digits(payload, "campaignId");
    const resourceName = `customers/${customer}/campaigns/${campaignId}`;
    return adsPost(
      customer,
      "campaigns:mutate",
      {
        operations: [{ update: { resourceName, status: "PAUSED" }, updateMask: "status" }],
      },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.update_ad_group_status") {
    rejectUnknown(payload, ["customerId", "adGroupId", "status"]);
    if (requireText(payload, "status", 16).toUpperCase() !== "PAUSED") {
      throw new HttpError(403, "policy_write_disabled");
    }
    const resourceName = `customers/${customer}/adGroups/${digits(payload, "adGroupId")}`;
    return adsPost(
      customer,
      "adGroups:mutate",
      {
        operations: [{ update: { resourceName, status: "PAUSED" }, updateMask: "status" }],
      },
      headers,
      timeoutMs,
    );
  }
  if (
    operation === "google_ads.add_campaign_geo_targets" ||
    operation === "google_ads.add_campaign_language_targets"
  ) {
    rejectUnknown(payload, ["customerId", "campaignResourceName", "criterionId"]);
    const field = operation.includes("language") ? "language" : "location";
    const constant = operation.includes("language") ? "languageConstants" : "geoTargetConstants";
    return adsPost(
      customer,
      "campaignCriteria:mutate",
      {
        operations: [
          {
            create: {
              campaign: resourceOf(customer, payload, "campaignResourceName", "campaigns"),
              [field]: {
                [operation.includes("language") ? "languageConstant" : "geoTargetConstant"]:
                  `${constant}/${digits(payload, "criterionId")}`,
              },
            },
          },
        ],
      },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.remove_campaign_geo_targets") {
    rejectUnknown(payload, ["customerId", "criterionResourceName"]);
    return adsPost(
      customer,
      "campaignCriteria:mutate",
      {
        operations: [
          { remove: resourceOf(customer, payload, "criterionResourceName", "campaignCriteria") },
        ],
      },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.add_negative_keywords") {
    rejectUnknown(payload, ["customerId", "campaignResourceName", "keywords", "matchType"]);
    const match = enumOf(payload, "matchType", ["EXACT", "PHRASE", "BROAD"], "EXACT");
    return adsPost(
      customer,
      "campaignCriteria:mutate",
      {
        operations: splitList(requireText(payload, "keywords", 500), ",").map((text) => ({
          create: {
            campaign: resourceOf(customer, payload, "campaignResourceName", "campaigns"),
            negative: true,
            keyword: { text, matchType: match },
          },
        })),
      },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.remove_campaign_negative_keywords") {
    rejectUnknown(payload, ["customerId", "campaignId", "keywords", "matchType"]);
    const campaignId = digits(payload, "campaignId");
    if ("matchType" in payload && payload.matchType !== undefined) {
      enumOf(payload, "matchType", ["EXACT", "PHRASE", "BROAD"], "EXACT");
    }
    splitList(requireText(payload, "keywords", 500), ",");
    return adsPost(
      customer,
      "googleAds:search",
      {
        query: `SELECT campaign.id, campaign_criterion.resource_name, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type FROM campaign_criterion WHERE campaign.id = ${campaignId} AND campaign_criterion.type = 'KEYWORD' AND campaign_criterion.negative = TRUE`,
      },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.set_bidding_strategy") {
    rejectUnknown(payload, [
      "customerId",
      "campaignResourceName",
      "strategy",
      "cpcBidCeilingMicros",
    ]);
    const strategy = enumOf(
      payload,
      "strategy",
      ["MANUAL_CPC", "MAXIMIZE_CLICKS", "MAXIMIZE_CONVERSIONS", "MAXIMIZE_CONVERSION_VALUE"],
      "MANUAL_CPC",
    );
    const ceiling = biddingCeiling(payload, strategy);
    const update: Record<string, unknown> = {
      resourceName: resourceOf(customer, payload, "campaignResourceName", "campaigns"),
    };
    let updateMask = "manualCpc";
    if (strategy === "MANUAL_CPC") update.manualCpc = {};
    else if (strategy === "MAXIMIZE_CLICKS") {
      update.targetSpend = ceiling === undefined ? {} : { cpcBidCeilingMicros: String(ceiling) };
      updateMask = ceiling === undefined ? "targetSpend" : "targetSpend.cpcBidCeilingMicros";
    } else if (strategy === "MAXIMIZE_CONVERSIONS") {
      update.maximizeConversions = {};
      updateMask = "maximizeConversions";
    } else {
      update.maximizeConversionValue = {};
      updateMask = "maximizeConversionValue";
    }
    return adsPost(
      customer,
      "campaigns:mutate",
      { operations: [{ update, updateMask }] },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.add_campaign_callout_assets") {
    rejectUnknown(payload, ["customerId", "campaignResourceName", "calloutText", "texts"]);
    return adsPost(
      customer,
      "assets:mutate",
      {
        operations: calloutTexts(payload).map((text) => ({
          create: { calloutAsset: { calloutText: text } },
        })),
      },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.add_campaign_sitelink_assets") {
    rejectUnknown(payload, [
      "customerId",
      "campaignResourceName",
      "linkText",
      "finalUrl",
      "description1",
      "description2",
      "sitelinks",
    ]);
    return adsPost(
      customer,
      "assets:mutate",
      { operations: sitelinkCreates(payload) },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.remove_campaign_callout_assets") {
    rejectUnknown(payload, ["customerId", "campaignId", "texts"]);
    const campaignId = digits(payload, "campaignId");
    splitList(requireText(payload, "texts", 500), ",");
    return adsPost(
      customer,
      "googleAds:search",
      {
        query: `SELECT campaign.id, campaign_asset.resource_name, asset.id, asset.callout_asset.callout_text FROM campaign_asset WHERE campaign.id = ${campaignId} AND campaign_asset.field_type = 'CALLOUT'`,
      },
      headers,
      timeoutMs,
    );
  }
  if (operation === "google_ads.remove_campaign_sitelink_assets") {
    rejectUnknown(payload, ["customerId", "assetLinkResourceName"]);
    return adsPost(
      customer,
      "campaignAssets:mutate",
      {
        operations: [
          { remove: resourceOf(customer, payload, "assetLinkResourceName", "campaignAssets") },
        ],
      },
      headers,
      timeoutMs,
    );
  }
  throw new HttpError(404, "unknown_operation");
}

function ga4(
  operation: string,
  payload: Record<string, unknown>,
  input: { bound: BoundResources; credential: CredentialBlob; config: AppConfig },
): OutboundRequest[] {
  const headers = bearer(input.credential);
  const timeoutMs = input.config.upstreamTimeoutMs;
  if (operation === "ga4.get_account_summaries") {
    rejectUnknown(payload, []);
    propertyOf(input.bound, payload);
    return [jsonCall("GET", `${GA4_ADMIN_ORIGIN}/v1beta/accountSummaries`, headers, timeoutMs)];
  }
  if (operation === "ga4.create_property") {
    rejectUnknown(payload, ["displayName", "accountId", "timeZone", "currencyCode"]);
    const account = accountOf(input.bound, payload);
    return [
      jsonCall("POST", `${GA4_ADMIN_ORIGIN}/v1beta/properties`, headers, timeoutMs, {
        parent: `accounts/${account}`,
        displayName: requireText(payload, "displayName", 100),
        timeZone: requireText(payload, "timeZone", 64),
        currencyCode: requireText(payload, "currencyCode", 8),
      }),
    ];
  }
  const property = propertyOf(input.bound, payload);
  if (operation === "ga4.get_property_details") {
    rejectUnknown(payload, ["propertyId"]);
    return [
      jsonCall("GET", `${GA4_ADMIN_ORIGIN}/v1beta/properties/${property}`, headers, timeoutMs),
    ];
  }
  if (operation === "ga4.list_google_ads_links") {
    rejectUnknown(payload, ["propertyId"]);
    return [
      jsonCall(
        "GET",
        `${GA4_ADMIN_ORIGIN}/v1beta/properties/${property}/googleAdsLinks`,
        headers,
        timeoutMs,
      ),
    ];
  }
  if (operation === "ga4.list_property_annotations") {
    rejectUnknown(payload, ["propertyId"]);
    return [
      jsonCall(
        "GET",
        `${GA4_ADMIN_ORIGIN}/v1alpha/properties/${property}/reportingDataAnnotations`,
        headers,
        timeoutMs,
      ),
    ];
  }
  if (operation === "ga4.get_custom_dimensions_and_metrics") {
    rejectUnknown(payload, ["propertyId"]);
    return [
      jsonCall(
        "GET",
        `${GA4_DATA_ORIGIN}/v1beta/properties/${property}/metadata`,
        headers,
        timeoutMs,
      ),
    ];
  }
  if (operation === "ga4.run_report") {
    rejectUnknown(payload, [
      "propertyId",
      "metrics",
      "dimensions",
      "dateRanges",
      "portfolioView",
      "minutes",
      "campaign",
      "expectedHostname",
    ]);
    const { campaign, expectedHostname } = payload;
    if (
      campaign !== undefined &&
      (typeof campaign !== "string" ||
        !/^[a-z0-9][a-z0-9_.-]{0,99}$/.test(campaign) ||
        typeof expectedHostname !== "string" ||
        !expectedHostname)
    ) {
      throw new HttpError(400, "invalid_payload");
    }
    if (
      campaign === undefined &&
      expectedHostname !== undefined &&
      input.bound.hostAliases === undefined
    )
      throw new HttpError(400, "invalid_payload");
    if (expectedHostname !== undefined && expectedHostname !== input.bound.hostFilter)
      throw new HttpError(403, "resource_not_granted");
    const enhanced = payload.portfolioView === "analytics_v1";
    if (enhanced && (!input.bound.hostFilter || campaign !== undefined || !payload.dateRanges))
      throw new HttpError(400, "invalid_payload");
    if (!enhanced && (payload.minutes !== undefined || payload.portfolioView !== undefined))
      throw new HttpError(400, "invalid_payload");
    const dateRange = optionalDateRange(payload, campaign !== undefined || enhanced);
    return [
      jsonCall(
        "POST",
        `${GA4_DATA_ORIGIN}/v1beta/properties/${property}:runReport`,
        headers,
        timeoutMs,
        reportBody(payload, input.bound, dateRange, campaign),
      ),
    ];
  }
  if (operation === "ga4.run_realtime_report") {
    rejectUnknown(payload, ["propertyId", "metrics", "dimensions"]);
    return [
      jsonCall(
        "POST",
        `${GA4_DATA_ORIGIN}/v1beta/properties/${property}:runRealtimeReport`,
        headers,
        timeoutMs,
        reportBody(payload, input.bound),
      ),
    ];
  }
  if (operation === "ga4.run_funnel_report" || operation === "ga4.run_conversions_report") {
    rejectUnknown(payload, ["propertyId", "metrics", "dimensions"]);
    const method = operation === "ga4.run_funnel_report" ? "runFunnelReport" : "runReport";
    return [
      jsonCall(
        "POST",
        `${GA4_DATA_ORIGIN}/v1alpha/properties/${property}:${method}`,
        headers,
        timeoutMs,
        reportBody(payload, input.bound),
      ),
    ];
  }
  if (operation === "ga4.create_data_stream") {
    rejectUnknown(payload, ["propertyId", "displayName", "hostname"]);
    const hostname = requireText(payload, "hostname", 200);
    if (input.bound.hostFilter && input.bound.hostFilter !== hostname) {
      throw new HttpError(403, "resource_not_granted");
    }
    return [
      jsonCall(
        "POST",
        `${GA4_ADMIN_ORIGIN}/v1beta/properties/${property}/dataStreams`,
        headers,
        timeoutMs,
        {
          displayName: requireText(payload, "displayName", 100),
          type: "WEB_DATA_STREAM",
          webStreamData: { defaultUri: `https://${hostname}` },
        },
      ),
    ];
  }
  throw new HttpError(404, "unknown_operation");
}

function xCalls(
  operation: string,
  payload: Record<string, unknown>,
  input: { bound: BoundResources; credential: CredentialBlob; config: AppConfig },
): OutboundRequest[] {
  const headers = bearer(input.credential);
  const timeoutMs = input.config.upstreamTimeoutMs;
  if (operation === "x.public_metrics") {
    rejectUnknown(payload, []);
    const account = input.bound.accountId;
    if (!account || !/^\d{1,32}$/.test(account)) throw new HttpError(409, "resource_not_bound");
    return [
      jsonCall(
        "GET",
        `${X_API_ORIGIN}/2/users/${account}?user.fields=public_metrics`,
        headers,
        timeoutMs,
      ),
    ];
  }
  rejectUnknown(payload, ["text", "mediaIds"]);
  const text = requireText(payload, "text", 280);
  const mediaIds = mediaIdList(payload);
  return [
    jsonCall("POST", `${X_API_ORIGIN}/2/tweets`, headers, timeoutMs, {
      text,
      ...(mediaIds ? { media: { media_ids: mediaIds } } : {}),
    }),
  ];
}

function telegram(
  payload: Record<string, unknown>,
  input: { bound: BoundResources; credential: CredentialBlob; config: AppConfig },
): OutboundRequest {
  rejectUnknown(payload, ["text"]);
  if (input.credential.kind !== "api_key") throw new HttpError(409, "credential_missing");
  const chat = input.bound.accountId;
  if (!chat || !/^-?\d{1,20}$/.test(chat)) throw new HttpError(409, "resource_not_bound");
  const token = input.credential.apiKey;
  return {
    url: `${TELEGRAM_ORIGIN}/bot${encodeURIComponent(token)}/sendMessage`,
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ chat_id: chat, text: requireText(payload, "text", 4096) }),
    timeoutMs: input.config.upstreamTimeoutMs,
    allowedHosts: [new URL(TELEGRAM_ORIGIN).host],
    logPath: "/sendMessage",
  };
}

function sociavault(
  operation: string,
  payload: Record<string, unknown>,
  input: { credential: CredentialBlob; config: AppConfig },
): OutboundRequest {
  const paths: Record<string, string> = {
    "sociavault.credits": "/v1/credits",
    "sociavault.twitter_search": "/v1/scrape/twitter/search",
    "sociavault.tiktok_search": "/v1/scrape/tiktok/search/top",
    "sociavault.reddit_search": "/v1/scrape/reddit/search",
  };
  const path = paths[operation];
  if (!path) throw new HttpError(404, "unknown_operation");
  if (input.credential.kind !== "api_key") throw new HttpError(409, "credential_missing");
  const url = new URL(`${SOCIAVAULT_ORIGIN}${path}`);
  if (operation === "sociavault.credits") rejectUnknown(payload, []);
  else {
    rejectUnknown(payload, ["query"]);
    url.searchParams.set("query", requireText(payload, "query", 200));
  }
  return {
    url: url.toString(),
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-API-Key": input.credential.apiKey,
    },
    timeoutMs: input.config.upstreamTimeoutMs,
    allowedHosts: [new URL(SOCIAVAULT_ORIGIN).host],
  };
}

function hiker(
  payload: Record<string, unknown>,
  input: { credential: CredentialBlob; config: AppConfig },
): OutboundRequest[] {
  rejectUnknown(payload, ["name"]);
  if (input.credential.kind !== "api_key") throw new HttpError(409, "credential_missing");
  const url = new URL(`${HIKER_ORIGIN}/v2/hashtag/medias/top`);
  url.searchParams.set("name", requireText(payload, "name", 80));
  const keys = [input.credential.apiKey, input.credential.fallbackApiKey].filter(
    (key): key is string => typeof key === "string" && key.length > 0,
  );
  return keys.map((key) => ({
    url: url.toString(),
    method: "GET" as const,
    headers: { Accept: "application/json", "x-access-key": key },
    timeoutMs: input.config.upstreamTimeoutMs,
    allowedHosts: [new URL(HIKER_ORIGIN).host],
  }));
}

function youtube(
  payload: Record<string, unknown>,
  input: { credential: CredentialBlob; config: AppConfig },
): OutboundRequest {
  rejectUnknown(payload, ["q", "maxResults"]);
  if (input.credential.kind !== "api_key") throw new HttpError(409, "credential_missing");
  const url = new URL(`${YOUTUBE_ORIGIN}/youtube/v3/search`);
  url.searchParams.set("part", "snippet");
  url.searchParams.set("type", "video");
  url.searchParams.set("q", requireText(payload, "q", 200));
  const max = optionalPositive(payload, "maxResults") ?? 5;
  if (max < 1 || max > 25) throw new HttpError(400, "invalid_payload");
  url.searchParams.set("maxResults", String(max));
  url.searchParams.set("key", input.credential.apiKey);
  return {
    url: url.toString(),
    method: "GET",
    headers: { Accept: "application/json" },
    timeoutMs: input.config.upstreamTimeoutMs,
    allowedHosts: [new URL(YOUTUBE_ORIGIN).host],
    logPath: "/youtube/v3/search",
  };
}

function customDefinitions(record: Record<string, unknown>): Record<string, unknown> {
  return {
    customDimensions: customFields(record.dimensions),
    customMetrics: customFields(record.metrics),
  };
}

function customFields(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    return (item as Record<string, unknown>).customDefinition === true;
  });
}

function readResponse(
  operation: string,
  response: UpstreamResponse,
  secrets: string[],
  bound: BoundResources,
): Record<string, unknown> {
  if (operation === "hikerapi.hashtag_top" && response.status === 402) {
    throw new HttpError(402, "upstream_payment_required", "upstream_payment_required");
  }
  const rest = restOperation(operation) !== undefined;
  if (response.status !== 200 && !(rest && response.status === 201)) {
    throw classifyHttpStatus(response.status);
  }
  if (response.bodyText.length === 0) return { measured: true, body: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.bodyText);
  } catch {
    throw new HttpError(502, "upstream_invalid_json", "upstream_invalid_json");
  }
  if (rest && Array.isArray(parsed)) parsed = { items: parsed };
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  const body = sanitizePublic(parsed, secrets);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  const record = body as Record<string, unknown>;
  if (
    operation === "google_ads.list_accounts" ||
    operation === "google_ads.list_accessible_customers"
  ) {
    return { measured: true, body: visibleCustomers(record, bound.customerId) };
  }
  if (operation === "ga4.get_account_summaries") {
    return { measured: true, body: visibleSummaries(record, bound.propertyId) };
  }
  if (operation === "ga4.get_custom_dimensions_and_metrics") {
    return { measured: true, body: customDefinitions(record) };
  }
  if (operation === "google_ads.download_image_asset") {
    return { measured: true, body: projectAsset(record) };
  }
  return { measured: true, body: record };
}

export async function executeFixedSequence(input: {
  operation: string;
  payload: Record<string, unknown>;
  bound: BoundResources;
  credential: CredentialBlob;
  config: AppConfig;
  transport: SocialDeps;
  fence: AttemptFence;
}): Promise<Record<string, unknown>> {
  if (isBlueskyOperation(input.operation)) return executeBluesky(input);
  if (isTelegramMedia(input.operation)) return executeTelegramMedia(input);
  if (isSocialOperation(input.operation)) {
    return executeSocial({ ...input, transport: input.transport as SocialDeps });
  }
  const requests = buildRequests(input);
  const secrets = secretsOf(input.credential);
  let last: Record<string, unknown> = {};
  let lastRaw: UpstreamResponse | null = null;
  for (let index = 0; index < requests.length; index += 1) {
    const request = requests[index];
    if (!request) break;
    const response = await sendWithRetry(request, input.transport, [], input.fence);
    if (
      input.operation === "hikerapi.hashtag_top" &&
      (response.status === 402 || response.status === 429) &&
      index < requests.length - 1
    ) {
      continue;
    }
    if (
      input.operation === "google_ads.keyword_ideas" ||
      input.operation === "google_ads.keyword_volume"
    )
      keywordDenial(response);
    last = readResponse(input.operation, response, secrets, input.bound);
    if (MI_OPS.some((op) => op === input.operation)) {
      const field = input.operation === "search_console.query" ? "rows" : "results";
      const body = last.body as Record<string, unknown> | null;
      const rows = body?.[field] ?? [];
      if (!body || !Array.isArray(rows)) throw new HttpError(502, "upstream_invalid_response");
      return {
        measured: true,
        body: { [field]: rows.slice(0, Number(input.payload.limit ?? 50)) },
      };
    }
    lastRaw = response;
  }
  if (lastRaw && linksCreatedAsset(input.operation)) {
    const follow = assetLinkRequest(input, lastRaw.bodyText);
    if (follow) {
      const linked = await sendWithRetry(follow, input.transport, [], input.fence);
      last = readResponse(input.operation, linked, secrets, input.bound);
    }
  }
  if (lastRaw && searchesBeforeRemove(input.operation)) {
    const follow = resolvedRemoval(input, lastRaw.bodyText);
    if (!follow.request) {
      return {
        provider: fixedProvider(input.operation),
        operation: input.operation,
        measured: true,
        body: { removed: [], unmatched: follow.unmatched },
      };
    }
    const removed = await sendWithRetry(follow.request, input.transport, [], input.fence);
    last = readResponse(input.operation, removed, secrets, input.bound);
    const body = last.body;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      last = {
        ...last,
        body: {
          ...(body as Record<string, unknown>),
          removed: follow.removed,
          unmatched: follow.unmatched,
        },
      };
    }
  }
  return { provider: fixedProvider(input.operation), operation: input.operation, ...last };
}

function searchesBeforeRemove(operation: string): boolean {
  return (
    operation === "google_ads.remove_campaign_callout_assets" ||
    operation === "google_ads.remove_campaign_negative_keywords"
  );
}

function resolvedRemoval(
  input: {
    operation: string;
    payload: Record<string, unknown>;
    bound: BoundResources;
    credential: CredentialBlob;
    config: AppConfig;
  },
  bodyText: string,
): { request: OutboundRequest | null; removed: string[]; unmatched: string[] } {
  const customer = input.bound.customerId;
  if (!customer) throw new HttpError(409, "resource_not_bound");
  const parsed = parseUpstreamObject(bodyText);
  const results = parsed.results;
  const rows = Array.isArray(results) ? results : [];
  if (input.operation === "google_ads.remove_campaign_callout_assets") {
    const wanted = splitList(requireText(input.payload, "texts", 500), ",");
    const existing = new Map<string, string>();
    for (const row of rows) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const record = row as Record<string, unknown>;
      const asset = record.asset;
      const link = record.campaignAsset;
      const text =
        asset && typeof asset === "object" && !Array.isArray(asset)
          ? ((asset as Record<string, unknown>).calloutAsset as Record<string, unknown> | undefined)
              ?.calloutText
          : undefined;
      const name =
        link && typeof link === "object" && !Array.isArray(link)
          ? (link as Record<string, unknown>).resourceName
          : undefined;
      if (typeof text === "string" && typeof name === "string") existing.set(text, name);
    }
    const matched = wanted.filter((text) => existing.has(text));
    const unmatched = wanted.filter((text) => !existing.has(text));
    const names = matched.map((text) =>
      boundResourceName(customer, existing.get(text) ?? "", "campaignAssets"),
    );
    if (names.length === 0) return { request: null, removed: [], unmatched };
    return {
      request: adsPost(
        customer,
        "campaignAssets:mutate",
        { operations: names.map((name) => ({ remove: name })), partialFailure: true },
        adsHeaders(input.credential, input.bound),
        input.config.upstreamTimeoutMs,
      ),
      removed: names,
      unmatched,
    };
  }
  const wanted = splitList(requireText(input.payload, "keywords", 500), ",");
  const matchFilter =
    "matchType" in input.payload && input.payload.matchType !== undefined
      ? enumOf(input.payload, "matchType", ["EXACT", "PHRASE", "BROAD"], "EXACT")
      : undefined;
  const existing = new Map<string, string>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const criterion = record.campaignCriterion;
    if (!criterion || typeof criterion !== "object" || Array.isArray(criterion)) continue;
    const keyword = (criterion as Record<string, unknown>).keyword;
    const name = (criterion as Record<string, unknown>).resourceName;
    if (
      !keyword ||
      typeof keyword !== "object" ||
      Array.isArray(keyword) ||
      typeof name !== "string"
    ) {
      continue;
    }
    const text = (keyword as Record<string, unknown>).text;
    const match = (keyword as Record<string, unknown>).matchType;
    if (typeof text !== "string") continue;
    if (matchFilter && match !== matchFilter) continue;
    existing.set(text, name);
  }
  const matched = wanted.filter((text) => existing.has(text));
  const unmatched = wanted.filter((text) => !existing.has(text));
  const names = matched.map((text) =>
    boundResourceName(customer, existing.get(text) ?? "", "campaignCriteria"),
  );
  if (names.length === 0) return { request: null, removed: [], unmatched };
  return {
    request: adsPost(
      customer,
      "campaignCriteria:mutate",
      { operations: names.map((name) => ({ remove: name })), partialFailure: true },
      adsHeaders(input.credential, input.bound),
      input.config.upstreamTimeoutMs,
    ),
    removed: names,
    unmatched,
  };
}

function parseUpstreamObject(bodyText: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new HttpError(502, "upstream_invalid_json", "upstream_invalid_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  return parsed as Record<string, unknown>;
}

function boundResourceName(customer: string, name: string, kind: string): string {
  const prefix = `customers/${customer}/${kind}/`;
  const rest = name.startsWith(prefix) ? name.slice(prefix.length) : "";
  if (!name.startsWith(prefix) || !/^[\w~.-]+$/.test(rest)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  return name;
}

function calloutTexts(payload: Record<string, unknown>): string[] {
  const single = "calloutText" in payload && payload.calloutText !== undefined;
  const many = "texts" in payload && payload.texts !== undefined;
  if (single === many) throw new HttpError(400, "invalid_payload");
  if (single) return [requireText(payload, "calloutText", 25)];
  const items = splitList(requireText(payload, "texts", 500), ",");
  if (items.some((item) => item.length > 25)) throw new HttpError(400, "invalid_payload");
  return items;
}

function sitelinkCreates(payload: Record<string, unknown>): Record<string, unknown>[] {
  const items = sitelinkItems(payload);
  return items.map((item) => {
    const sitelink: Record<string, string> = { linkText: item.linkText };
    if (item.description1 && item.description2) {
      sitelink.description1 = item.description1;
      sitelink.description2 = item.description2;
    }
    return { create: { finalUrls: [item.finalUrl], sitelinkAsset: sitelink } };
  });
}

function sitelinkItems(payload: Record<string, unknown>): Array<{
  linkText: string;
  finalUrl: string;
  description1?: string;
  description2?: string;
}> {
  if ("sitelinks" in payload && payload.sitelinks !== undefined) {
    const value = payload.sitelinks;
    if (!Array.isArray(value) || value.length === 0 || value.length > 10) {
      throw new HttpError(400, "invalid_payload");
    }
    return value.map((entry) => sitelinkItem(entry));
  }
  return [sitelinkItem(payload)];
}

function sitelinkItem(entry: unknown): {
  linkText: string;
  finalUrl: string;
  description1?: string;
  description2?: string;
} {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new HttpError(400, "invalid_payload");
  }
  const record = entry as Record<string, unknown>;
  const linkText = requireText(record, "linkText", 25);
  const finalUrl = publicHttps(requireText(record, "finalUrl", 300));
  const description1 = optionalText(record, "description1", 35);
  const description2 = optionalText(record, "description2", 35);
  if ((description1 && !description2) || (description2 && !description1)) {
    throw new HttpError(400, "invalid_payload");
  }
  return {
    linkText,
    finalUrl,
    ...(description1 && description2 ? { description1, description2 } : {}),
  };
}

function biddingCeiling(payload: Record<string, unknown>, strategy: string): number | undefined {
  if (!("cpcBidCeilingMicros" in payload) || payload.cpcBidCeilingMicros === undefined) {
    if (strategy !== "MAXIMIZE_CLICKS") return undefined;
    return undefined;
  }
  if (strategy !== "MAXIMIZE_CLICKS") throw new HttpError(400, "invalid_payload");
  const value = payload.cpcBidCeilingMicros;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 1_000_000_000_000
  ) {
    throw new HttpError(400, "invalid_payload");
  }
  return value === 0 ? undefined : value;
}

function mediaIdList(payload: Record<string, unknown>): string[] | undefined {
  if (!("mediaIds" in payload) || payload.mediaIds === undefined) return undefined;
  const value = payload.mediaIds;
  if (!Array.isArray(value) || value.length === 0 || value.length > 4) {
    throw new HttpError(400, "invalid_payload");
  }
  return value.map((item) => {
    if (typeof item !== "string" || !/^[\w-]{1,64}$/.test(item))
      throw new HttpError(400, "invalid_payload");
    return item;
  });
}

function publicAssetUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    return publicHttps(value);
  } catch {
    return null;
  }
}

function optionalText(
  payload: Record<string, unknown>,
  key: string,
  max: number,
): string | undefined {
  if (!(key in payload) || payload[key] === undefined) return undefined;
  return requireText(payload, key, max);
}

function linksCreatedAsset(operation: string): boolean {
  return (
    operation === "google_ads.add_campaign_callout_assets" ||
    operation === "google_ads.add_campaign_sitelink_assets"
  );
}

function assetLinkRequest(
  input: {
    operation: string;
    payload: Record<string, unknown>;
    bound: BoundResources;
    credential: CredentialBlob;
    config: AppConfig;
  },
  bodyText: string,
): OutboundRequest | null {
  const customer = input.bound.customerId;
  if (!customer) throw new HttpError(409, "resource_not_bound");
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new HttpError(502, "upstream_invalid_json", "upstream_invalid_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  const results = (parsed as Record<string, unknown>).results;
  if (!Array.isArray(results) || results.length === 0) return null;
  const prefix = `customers/${customer}/assets/`;
  const names = results.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
    }
    const name = (item as Record<string, unknown>).resourceName;
    const rest = typeof name === "string" ? name.slice(prefix.length) : "";
    if (typeof name !== "string" || !name.startsWith(prefix) || !/^[\w~-]+$/.test(rest)) {
      throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
    }
    return name;
  });
  const campaign = resourceOf(customer, input.payload, "campaignResourceName", "campaigns");
  const fieldType = input.operation.includes("sitelink") ? "SITELINK" : "CALLOUT";
  return adsPost(
    customer,
    "campaignAssets:mutate",
    {
      operations: names.map((asset) => ({ create: { asset, campaign, fieldType } })),
    },
    adsHeaders(input.credential, input.bound),
    input.config.upstreamTimeoutMs,
  );
}

function visibleCustomers(
  body: Record<string, unknown>,
  customer: string | undefined,
): Record<string, unknown> {
  const names = body.resourceNames;
  const allowed = customer ? `customers/${customer}` : "";
  const resourceNames = Array.isArray(names)
    ? names.filter((name) => typeof name === "string" && name === allowed)
    : [];
  return { resourceNames };
}

function visibleSummaries(
  body: Record<string, unknown>,
  propertyId: string | undefined,
): Record<string, unknown> {
  const summaries = body.accountSummaries;
  if (!Array.isArray(summaries) || !propertyId) return { accountSummaries: [] };
  const property = `properties/${propertyId}`;
  const accountSummaries = summaries.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const record = entry as Record<string, unknown>;
    const properties = record.propertySummaries;
    if (!Array.isArray(properties)) return [];
    const match = properties.filter((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      return (item as Record<string, unknown>).property === property;
    });
    if (match.length === 0) return [];
    return [{ account: record.account ?? null, propertySummaries: match }];
  });
  return { accountSummaries };
}

function projectAsset(body: Record<string, unknown>): Record<string, unknown> {
  const results = body.results;
  if (!Array.isArray(results) || results.length === 0) return { results: [] };
  const first = results[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) return { results: [] };
  const asset = (first as Record<string, unknown>).asset;
  if (!asset || typeof asset !== "object" || Array.isArray(asset)) return { results: [] };
  const record = asset as Record<string, unknown>;
  const image = record.imageAsset;
  const full =
    image && typeof image === "object" && !Array.isArray(image)
      ? (image as Record<string, unknown>).fullSize
      : undefined;
  const size =
    full && typeof full === "object" && !Array.isArray(full)
      ? (full as Record<string, unknown>)
      : undefined;
  const file =
    image && typeof image === "object" && !Array.isArray(image)
      ? (image as Record<string, unknown>).fileSize
      : undefined;
  return {
    results: [
      {
        asset: {
          id: record.id ?? null,
          name: record.name ?? null,
          imageUrl: publicAssetUrl(size?.url),
          widthPixels: size?.widthPixels ?? null,
          heightPixels: size?.heightPixels ?? null,
          fileSize: file ?? null,
        },
      },
    ],
    stored: false,
  };
}

function adsHeaders(credential: CredentialBlob, bound: BoundResources): Record<string, string> {
  if (credential.kind !== "authorized_user" || !credential.accessToken) {
    throw new HttpError(409, "credential_missing");
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${credential.accessToken}`,
    ...(credential.developerToken ? { "developer-token": credential.developerToken } : {}),
    "content-type": "application/json",
    accept: "application/json",
  };
  if (bound.loginCustomerId) {
    if (!/^\d{10}$/.test(bound.loginCustomerId)) throw new HttpError(400, "invalid_payload");
    headers["login-customer-id"] = bound.loginCustomerId;
  }
  return headers;
}

function bearer(credential: CredentialBlob): Record<string, string> {
  const token =
    credential.kind === "authorized_user"
      ? credential.accessToken
      : credential.kind === "oauth"
        ? credential.accessToken
        : undefined;
  if (!token) throw new HttpError(409, "credential_missing");
  return {
    Authorization: `Bearer ${token}`,
    accept: "application/json",
    "content-type": "application/json",
  };
}

function adsPost(
  customer: string,
  method: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
): OutboundRequest {
  return {
    url: `${ADS}/customers/${customer}/${method}`,
    method: "POST",
    headers,
    body: JSON.stringify(body),
    timeoutMs,
    allowedHosts: [new URL(GOOGLE_ADS_ORIGIN).host],
  };
}

function jsonCall(
  method: "GET" | "POST",
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  body?: unknown,
): OutboundRequest {
  return {
    url,
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    timeoutMs,
    allowedHosts: [new URL(url).host],
  };
}

function secretsOf(credential: CredentialBlob): string[] {
  if (credential.kind === "api_key") {
    return [credential.apiKey, credential.fallbackApiKey ?? ""].filter((value) => value.length > 0);
  }
  if (credential.kind === "authorized_user") {
    return [
      credential.accessToken ?? "",
      credential.developerToken ?? "",
      credential.refreshToken,
    ].filter((value) => value.length > 0);
  }
  return [credential.accessToken, credential.refreshToken ?? ""].filter(
    (value) => value.length > 0,
  );
}

function customerOf(bound: BoundResources, payload: Record<string, unknown>): string {
  const customer = bound.customerId;
  if (!customer || !/^\d{10}$/.test(customer)) throw new HttpError(409, "resource_not_bound");
  if (
    "customerId" in payload &&
    payload.customerId !== undefined &&
    payload.customerId !== customer
  ) {
    throw new HttpError(403, "resource_not_granted");
  }
  return customer;
}

function propertyOf(bound: BoundResources, payload: Record<string, unknown>): string {
  const property = bound.propertyId;
  if (!property || !/^\d{1,20}$/.test(property)) throw new HttpError(409, "resource_not_bound");
  if (
    "propertyId" in payload &&
    payload.propertyId !== undefined &&
    payload.propertyId !== property
  ) {
    throw new HttpError(403, "resource_not_granted");
  }
  return property;
}

function accountOf(bound: BoundResources, payload: Record<string, unknown>): string {
  const account = bound.accountId;
  if (!account || !/^\d{1,20}$/.test(account)) throw new HttpError(409, "resource_not_bound");
  if ("accountId" in payload && payload.accountId !== undefined && payload.accountId !== account) {
    throw new HttpError(403, "resource_not_granted");
  }
  return account;
}

function assertGaql(query: string, customer: string): void {
  if (/;|https?:|\/\*/i.test(query)) throw new HttpError(400, "invalid_payload");
  const found = query.match(/customers\/(\d+)/g) ?? [];
  for (const item of found) {
    if (!item.endsWith(customer)) throw new HttpError(403, "resource_not_granted");
  }
}

function structuredSearch(payload: Record<string, unknown>, customer: string): string {
  const resource = ident(payload, "resource");
  const fields = payload.fields;
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > 20) {
    throw new HttpError(400, "invalid_payload");
  }
  const selected = fields.map((field) => {
    if (typeof field !== "string" || !/^[a-z][a-z0-9_.]{0,80}$/.test(field)) {
      throw new HttpError(400, "invalid_payload");
    }
    return field;
  });
  const conditions = stringList(payload, "conditions");
  const orderings = stringList(payload, "orderings");
  for (const part of [...conditions, ...orderings]) assertGaql(part, customer);
  let query = `SELECT ${selected.join(",")} FROM ${resource}`;
  if (conditions.length > 0) query += ` WHERE ${conditions.join(" AND ")}`;
  if (orderings.length > 0) query += ` ORDER BY ${orderings.join(",")}`;
  const limit = optionalPositive(payload, "limit");
  if (limit !== undefined) {
    if (limit > 100) throw new HttpError(400, "invalid_payload");
    query += ` LIMIT ${limit}`;
  }
  return query;
}

function performanceQuery(resource: string, days: number): string {
  const subject =
    resource === "campaign"
      ? "campaign.id, campaign.name, campaign.status"
      : "ad_group_ad.ad.id, ad_group_ad.status";
  return `SELECT ${subject}, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions FROM ${resource} WHERE segments.date DURING LAST_${days}_DAYS ORDER BY metrics.cost_micros DESC LIMIT 50`;
}

function reportBody(
  payload: Record<string, unknown>,
  bound: BoundResources,
  dateRange?: { startDate: string; endDate: string },
  campaign?: string,
): Record<string, unknown> {
  const metrics = stringList(payload, "metrics");
  const dimensions = stringList(payload, "dimensions");
  if (metrics.length === 0) throw new HttpError(400, "invalid_payload");
  const body: Record<string, unknown> = {
    metrics: metrics.map((name) => ({ name })),
    dimensions: dimensions.map((name) => ({ name })),
  };
  if (dateRange) {
    body.dateRanges = [{ startDate: dateRange.startDate, endDate: dateRange.endDate }];
  }
  if (bound.hostFilter) {
    const hostnameFilter = {
      filter: {
        fieldName: "hostName",
        ...(bound.hostAliases?.length
          ? { inListFilter: { values: [bound.hostFilter, ...bound.hostAliases] } }
          : { stringFilter: { value: bound.hostFilter, matchType: "EXACT" } }),
      },
    };
    body.dimensionFilter = campaign
      ? {
          andGroup: {
            expressions: [
              hostnameFilter,
              {
                filter: {
                  fieldName: "sessionManualCampaignName",
                  stringFilter: { value: campaign, matchType: "EXACT", caseSensitive: true },
                },
              },
            ],
          },
        }
      : hostnameFilter;
  }
  if (payload.minutes !== undefined) {
    const m = payload.minutes;
    if (
      !Array.isArray(m) ||
      m.length !== 2 ||
      !m.every((x) => typeof x === "string" && /^\d{12}$/.test(x)) ||
      m[0] > m[1] ||
      !body.dimensionFilter
    )
      throw new HttpError(400, "invalid_payload");
    const instant = (s: string) =>
      Date.parse(
        s.slice(0, 4) +
          "-" +
          s.slice(4, 6) +
          "-" +
          s.slice(6, 8) +
          "T" +
          s.slice(8, 10) +
          ":" +
          s.slice(10) +
          "Z",
      );
    const start = instant(m[0]),
      end = instant(m[1]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end - start > 26 * 3600000)
      throw new HttpError(400, "invalid_payload");
    const values: string[] = [];
    for (let i = start; i <= end; i += 60000)
      values.push(new Date(i).toISOString().replace(/\D/g, "").slice(0, 12));
    if (values[0] !== m[0] || values.at(-1) !== m[1]) throw new HttpError(400, "invalid_payload");
    body.dimensionFilter = {
      andGroup: {
        expressions: [
          body.dimensionFilter,
          {
            filter: { fieldName: "dateHourMinute", inListFilter: { values, caseSensitive: true } },
          },
        ],
      },
    };
  }
  return body;
}

function isCampaignDateRange(startDate: string, endDate: string): boolean {
  const timestamp = (date: string) => {
    if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date)) return NaN;
    const parsed = new Date(`${date}T00:00:00Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
      ? parsed.getTime()
      : NaN;
  };
  const span = timestamp(endDate) - timestamp(startDate);
  return span >= 0 && span < 92 * 86_400_000;
}

function optionalDateRange(
  payload: Record<string, unknown>,
  campaign: boolean,
): { startDate: string; endDate: string } | undefined {
  if (payload.dateRanges === undefined) {
    if (campaign) throw new HttpError(400, "invalid_payload");
    return undefined;
  }
  const value = payload.dateRanges;
  if (!Array.isArray(value) || value.length !== 1) throw new HttpError(400, "invalid_payload");
  const item = value[0];
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new HttpError(400, "invalid_payload");
  }
  const record = item as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 2 ||
    !Object.hasOwn(record, "startDate") ||
    !Object.hasOwn(record, "endDate")
  ) {
    throw new HttpError(400, "invalid_payload");
  }
  const startDate = record.startDate;
  const endDate = record.endDate;
  if (typeof startDate !== "string" || typeof endDate !== "string") {
    throw new HttpError(400, "invalid_payload");
  }
  const pair = `${startDate}/${endDate}`;
  if (
    pair !== "7daysAgo/yesterday" &&
    pair !== "28daysAgo/yesterday" &&
    !(campaign && isCampaignDateRange(startDate, endDate))
  ) {
    throw new HttpError(400, "invalid_payload");
  }
  return { startDate, endDate };
}

function resourceOf(
  customer: string,
  payload: Record<string, unknown>,
  key: string,
  kind: string,
): string {
  const value = payload[key];
  const prefix = `customers/${customer}/${kind}/`;
  if (typeof value !== "string" || !value.startsWith(prefix)) {
    throw new HttpError(403, "resource_not_granted");
  }
  const rest = value.slice(prefix.length);
  if (!/^[\w~-]+$/.test(rest)) throw new HttpError(403, "resource_not_granted");
  return value;
}

function rejectUnknown(payload: Record<string, unknown>, keys: readonly string[]): void {
  for (const key of Object.keys(payload)) {
    if (!keys.includes(key)) throw new HttpError(400, "invalid_payload");
  }
}

function requireText(payload: Record<string, unknown>, key: string, max: number): string {
  const value = payload[key];
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new HttpError(400, "invalid_payload");
  }
  return value;
}

function digits(payload: Record<string, unknown>, key: string): string {
  const value = requireText(payload, key, 20);
  if (!/^\d+$/.test(value)) throw new HttpError(400, "invalid_payload");
  return value;
}

function positiveInt(payload: Record<string, unknown>, key: string): number {
  const value = payload[key];
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 1_000_000_000_000
  ) {
    throw new HttpError(400, "invalid_payload");
  }
  return value;
}

function optionalPositive(payload: Record<string, unknown>, key: string): number | undefined {
  if (!(key in payload) || payload[key] === undefined) return undefined;
  return positiveInt(payload, key);
}

function daysOf(payload: Record<string, unknown>): number {
  const days = optionalPositive(payload, "days") ?? 30;
  if (days > 90) throw new HttpError(400, "invalid_payload");
  return days;
}

function boolOf(payload: Record<string, unknown>, key: string, fallback: boolean): boolean {
  if (!(key in payload) || payload[key] === undefined) return fallback;
  if (typeof payload[key] !== "boolean") throw new HttpError(400, "invalid_payload");
  return payload[key] as boolean;
}

function enumOf(
  payload: Record<string, unknown>,
  key: string,
  allowed: readonly string[],
  fallback: string,
): string {
  if (!(key in payload) || payload[key] === undefined) return fallback;
  const value = requireText(payload, key, 32).toUpperCase();
  if (!allowed.includes(value)) throw new HttpError(400, "invalid_payload");
  return value;
}

function ident(payload: Record<string, unknown>, key: string): string {
  const value = requireText(payload, key, 64);
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(value)) throw new HttpError(400, "invalid_payload");
  return value;
}

function stringList(payload: Record<string, unknown>, key: string): string[] {
  if (!(key in payload) || payload[key] === undefined) return [];
  const value = payload[key];
  if (!Array.isArray(value) || value.length > 20) throw new HttpError(400, "invalid_payload");
  return value.map((entry) => {
    if (typeof entry !== "string" || !/^[A-Za-z0-9_.= <>'!-]{1,120}$/.test(entry)) {
      throw new HttpError(400, "invalid_payload");
    }
    return entry;
  });
}

function splitList(value: string, separator: string): string[] {
  const items = value
    .split(separator)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (items.length === 0 || items.length > 20) throw new HttpError(400, "invalid_payload");
  if (items.some((item) => item.length > 90)) throw new HttpError(400, "invalid_payload");
  return items;
}

function publicHttps(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, "invalid_payload");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new HttpError(400, "invalid_payload");
  }
  const host = url.hostname;
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal" ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0)/.test(host)
  ) {
    throw new HttpError(400, "upstream_host_rejected");
  }
  return url.toString();
}
