import { describe, expect, test } from "bun:test";

import { writeScopeFor } from "../../../src/server/operations/fixed.js";
import { socialWriteScope } from "../../../src/server/operations/social-exec.js";
import { socialProductOwnerDenial } from "../../../src/server/policy/product-boundary.js";
import type { ServiceId } from "../../../src/server/providers/catalog.js";

const NON_POST: ServiceId[] = ["kit", "admin", "marketing"];
const ALL: ServiceId[] = ["post", "kit", "admin", "marketing"];

const SOCIAL_WRITES = [
  "instagram.publish",
  "facebook.publish_feed",
  "linkedin.ugc_post",
  "threads.publish",
  "pinterest.create_pin",
  "tiktok.publish_init",
  "youtube.upload",
  "youtube.set_thumbnail",
  "x.upload_media",
] as const;

const READS = [
  "instagram.profile",
  "instagram.media_insights",
  "facebook.profile",
  "linkedin.profile",
  "linkedin.social_actions",
  "threads.profile",
  "pinterest.profile",
  "pinterest.list_boards",
  "tiktok.profile",
  "tiktok.publish_status",
  "youtube.channel",
  "youtube.upload_status",
  "x.tweet_metrics",
  "x.public_metrics",
  "google_ads.list_accounts",
  "ga4.run_report",
] as const;

const TELEGRAM = [
  "telegram.send_message",
  "telegram.send_photo",
  "telegram.send_media",
  "telegram.send_media_group",
] as const;

const ADS_GA4_WRITES = [
  "google_ads.create_campaign_budget",
  "google_ads.update_campaign_status",
  "ga4.create_property",
  "ga4.create_data_stream",
] as const;

const UNKNOWN = ["not.an.operation", "gtm.publish_version", "instagram.publish.extra"] as const;

describe("social product owner boundary", () => {
  test("denies kit, admin, and marketing for social writes and x.publish_tweet", () => {
    expect(socialWriteScope("x.publish_tweet")).toBeNull();
    expect(writeScopeFor("x.publish_tweet")).toBe("operations.execute:publish");
    for (const operation of SOCIAL_WRITES) {
      expect(socialWriteScope(operation)).toBe("operations.execute:publish");
      expect(writeScopeFor(operation)).toBe("operations.execute:publish");
    }
    for (const operation of [...SOCIAL_WRITES, "x.publish_tweet"]) {
      for (const serviceId of NON_POST) {
        expect(socialProductOwnerDenial(serviceId === "post", operation)).toBe(
          "product_owner_denied",
        );
      }
      expect(socialProductOwnerDenial(true, operation)).toBeNull();
    }
  });

  test("leaves reads, telegram, ads, ga4, and unknown names unchanged", () => {
    for (const operation of TELEGRAM) {
      expect(socialWriteScope(operation)).toBeNull();
      expect(writeScopeFor(operation)).toBe("operations.execute:publish");
    }
    expect(writeScopeFor("google_ads.update_campaign_status")).toBe("operations.execute:ads.write");
    expect(writeScopeFor("ga4.create_property")).toBe("operations.execute:ga4.write");
    expect(writeScopeFor("instagram.profile")).toBeNull();
    expect(writeScopeFor("not.an.operation")).toBeNull();
    for (const operation of [...READS, ...TELEGRAM, ...ADS_GA4_WRITES, ...UNKNOWN]) {
      expect(socialWriteScope(operation)).toBeNull();
      for (const serviceId of ALL) {
        expect(socialProductOwnerDenial(serviceId === "post", operation)).toBeNull();
      }
    }
  });
});
