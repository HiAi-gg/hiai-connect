import { expect, test } from "bun:test";
import {
  discoverGa4,
  parseGa4Portfolio,
  portfolioBinding,
} from "../../src/server/operations/ga4-portfolio.js";

const bindings = [
  {
    projectId: "meadow",
    propertyId: "987654321",
    hostname: "meadow.example",
    aliases: ["www.meadow.example"],
  },
  { projectId: "meadow-ru", propertyId: "987654321", hostname: "orchard.example", aliases: [] },
];
const config = { connectionId: "shared-google", ownerId: "owner", bindings };
const portfolio = parseGa4Portfolio(JSON.stringify(config));
const report = {
  connectionId: "shared-google",
  projectId: "meadow",
  operation: "ga4.run_report",
  payload: { propertyId: "987654321", expectedHostname: "meadow.example" },
};

test("isolates distinct hosts sharing the same Google property", () => {
  expect(portfolioBinding(portfolio, "marketing", report)).toEqual(bindings[0]);
  expect(
    portfolioBinding(portfolio, "marketing", {
      ...report,
      projectId: "meadow-ru",
      payload: { ...report.payload, expectedHostname: "orchard.example" },
    }),
  ).toEqual(bindings[1]);
  expect(() =>
    portfolioBinding(portfolio, "marketing", { ...report, projectId: "meadow-ru" }),
  ).toThrow();
  expect(() =>
    portfolioBinding(portfolio, "marketing", {
      ...report,
      payload: { ...report.payload, propertyId: "7" },
    }),
  ).toThrow();
  expect(() =>
    portfolioBinding(portfolio, "marketing", {
      ...report,
      payload: { ...report.payload, expectedHostname: "www.meadow.example" },
    }),
  ).toThrow();
});

test("shared credential is unavailable to other callers and operations", () => {
  expect(() => portfolioBinding(portfolio, "kit", report)).toThrow();
  expect(() =>
    portfolioBinding(portfolio, "marketing", { ...report, operation: "ga4.run_realtime_report" }),
  ).toThrow();
  expect(
    portfolioBinding(portfolio, "marketing", { ...report, connectionId: "legacy" }),
  ).toBeUndefined();
  expect(() =>
    parseGa4Portfolio(
      JSON.stringify({
        ...config,
        bindings: [...bindings, { ...bindings[1], hostname: "www.meadow.example" }],
      }),
    ),
  ).toThrow();
});

test("discovery is paginated, read-only, fenced, and returns web-stream hostnames", async () => {
  const events: string[] = [];
  const result = await discoverGa4(
    async (input, init) => {
      events.push("fetch");
      const url = new URL(String(input));
      expect(url.origin).toBe("https://analyticsadmin.googleapis.com");
      expect(url.pathname).toBe("/v1beta/properties/987654321/dataStreams");
      expect(url.searchParams.get("pageToken")).toBe("opaque");
      expect(init?.redirect).toBe("error");
      return Response.json({
        nextPageToken: "next",
        dataStreams: [
          {
            type: "WEB_DATA_STREAM",
            name: "properties/987654321/dataStreams/1",
            webStreamData: {
              defaultUri: "https://meadow.example",
              measurementId: "G-FIXTURE",
            },
          },
          { type: "ANDROID_APP_DATA_STREAM", name: "properties/987654321/dataStreams/2" },
        ],
      });
    },
    "fixture-access",
    { propertyId: "987654321", pageToken: "opaque" },
    {
      async prepare() {
        events.push("grant");
      },
      async release() {
        events.push("release");
      },
    },
    1000,
  );
  expect(events).toEqual(["grant", "fetch", "release"]);
  expect(result).toEqual({
    propertyId: "987654321",
    nextPageToken: "next",
    streams: [
      {
        hostname: "meadow.example",
        measurementId: "G-FIXTURE",
        name: "properties/987654321/dataStreams/1",
      },
    ],
  });
});
