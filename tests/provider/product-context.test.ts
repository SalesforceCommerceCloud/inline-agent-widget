import { describe, expect, it } from "vitest";
import {
  buildPdpInlineContext,
  buildPlpInlineContext,
  buildSrpInlineContext,
  resolveProductId,
} from "../../src/provider/product-context";

describe("resolveProductId", () => {
  it("reads the id from the configured query-string param (SFRA Product-Show shape)", () => {
    expect(
      resolveProductId(
        {
          search: "?pid=25752986M&foo=bar",
          pathname: "/on/demandware.store/Sites-RefArch-Site/en_US/Product-Show",
        },
        { productIdParam: "pid" },
      ),
    ).toBe("25752986M");
  });

  it("reads the id from the path via the pattern's first capture group (PWA shape)", () => {
    expect(
      resolveProductId(
        { search: "", pathname: "/en-US/product/25752986M" },
        { productIdPattern: "/product/([^/?#]+)" },
      ),
    ).toBe("25752986M");
  });

  it("prefers the query param over the path pattern when both resolve", () => {
    expect(
      resolveProductId(
        { search: "?pid=FROM_PARAM", pathname: "/product/FROM_PATH" },
        { productIdParam: "pid", productIdPattern: "/product/([^/?#]+)" },
      ),
    ).toBe("FROM_PARAM");
  });

  it("falls back to the pattern when the param is configured but absent from the URL", () => {
    expect(
      resolveProductId(
        { search: "?other=x", pathname: "/product/FROM_PATH" },
        { productIdParam: "pid", productIdPattern: "/product/([^/?#]+)" },
      ),
    ).toBe("FROM_PATH");
  });

  it("uses default PWA fallback (/product/<id>) when neither strategy is configured", () => {
    expect(
      resolveProductId(
        { search: "?color=BLACKWL", pathname: "/global/en-GB/product/25686544M" },
        {},
      ),
    ).toBe("25686544M");
  });

  it("returns null when neither strategy is configured and no defaults match (no DOM)", () => {
    expect(resolveProductId({ search: "?foo=bar", pathname: "/category/tops" }, {})).toBeNull();
  });

  it("returns null when the param is present but empty", () => {
    expect(
      resolveProductId({ search: "?pid=", pathname: "/x" }, { productIdParam: "pid" }),
    ).toBeNull();
  });

  it("returns null when the pattern does not match the path", () => {
    expect(
      resolveProductId(
        { search: "", pathname: "/category/tops" },
        { productIdPattern: "/product/([^/?#]+)" },
      ),
    ).toBeNull();
  });

  it("returns null (does not throw) for an invalid regex pattern", () => {
    const args = [
      { search: "", pathname: "/product/X" },
      { productIdPattern: "(" },
    ] as const;
    expect(() => resolveProductId(...args)).not.toThrow();
    expect(resolveProductId(...args)).toBeNull();
  });

  it("decodes a percent-encoded path segment", () => {
    expect(
      resolveProductId(
        { search: "", pathname: "/product/ab%20cd" },
        { productIdPattern: "/product/([^/?#]+)" },
      ),
    ).toBe("ab cd");
  });

  it("returns null (does not throw) when the matched segment is a malformed %-escape", () => {
    const args = [
      { search: "", pathname: "/product/%E0%A4%A" },
      { productIdPattern: "/product/([^/?#]+)" },
    ] as const;
    expect(() => resolveProductId(...args)).not.toThrow();
    expect(resolveProductId(...args)).toBeNull();
  });
});

describe("buildPdpInlineContext", () => {
  it("builds a single commerce_agent_context StructuredValue with the expected object", () => {
    const context = buildPdpInlineContext("1050633A6D");
    expect(context).toHaveLength(1);
    expect(context[0].name).toBe("commerce_agent_context");
    expect(context[0].value).toEqual({
      valueType: "StructuredValue",
      value: {
        version: "1.0.0",
        page_context_type: "pdp_inline",
        page_context_data: { id: "1050633A6D" },
      },
    });
  });

  it("includes suggestion_routing when explicitly enabled", () => {
    const context = buildPdpInlineContext("1050633A6D", { suggestionRouting: true });
    const val = context[0].value as { valueType: "StructuredValue"; value: Record<string, unknown> };
    expect(val.value.suggestion_routing).toBe(true);
  });

  it("omits suggestion_routing when not enabled", () => {
    const context = buildPdpInlineContext("1050633A6D");
    const val = context[0].value as { valueType: "StructuredValue"; value: Record<string, unknown> };
    expect(val.value.suggestion_routing).toBeUndefined();
  });

  it("preserves special characters in product ids", () => {
    const productId = 'sku"\\\nnext';
    const context = buildPdpInlineContext(productId);

    const val = context[0].value as { valueType: "StructuredValue"; value: Record<string, unknown> };
    expect((val.value.page_context_data as { id: string }).id).toBe(productId);
  });

  it("uses the latest product id when context is rebuilt after navigation", () => {
    const first = buildPdpInlineContext("PRODUCT-A");
    const second = buildPdpInlineContext("PRODUCT-B");

    const valA = first[0].value as { valueType: "StructuredValue"; value: Record<string, unknown> };
    const valB = second[0].value as { valueType: "StructuredValue"; value: Record<string, unknown> };
    expect((valA.value.page_context_data as { id: string }).id).toBe("PRODUCT-A");
    expect((valB.value.page_context_data as { id: string }).id).toBe("PRODUCT-B");
  });
});

describe("buildPlpInlineContext", () => {
  it("builds a plp_inline StructuredValue with category: { id, name }", () => {
    const context = buildPlpInlineContext({ id: "mens-clothing-jackets", name: "Men's Jackets" });
    expect(context).toHaveLength(1);
    expect(context[0].name).toBe("commerce_agent_context");
    expect(context[0].value).toEqual({
      valueType: "StructuredValue",
      value: {
        version: "1.0.0",
        page_context_type: "plp_inline",
        page_context_data: { category: { id: "mens-clothing-jackets", name: "Men's Jackets" } },
      },
    });
  });

  it("omits name when not provided", () => {
    const context = buildPlpInlineContext({ id: "electronics" });
    const val = context[0].value as { value: { page_context_data: { category: { id: string; name?: string } } } };
    expect(val.value.page_context_data.category).toEqual({ id: "electronics" });
  });

  it("includes suggestion_routing when explicitly enabled", () => {
    const context = buildPlpInlineContext({ id: "electronics" }, { suggestionRouting: true });
    const val = context[0].value as { valueType: "StructuredValue"; value: Record<string, unknown> };
    expect(val.value.suggestion_routing).toBe(true);
  });

  it("omits suggestion_routing when not enabled", () => {
    const context = buildPlpInlineContext({ id: "electronics" });
    const val = context[0].value as { valueType: "StructuredValue"; value: Record<string, unknown> };
    expect(val.value.suggestion_routing).toBeUndefined();
  });
});

describe("buildSrpInlineContext", () => {
  it("builds a srp_inline StructuredValue with the search query", () => {
    const context = buildSrpInlineContext("waterproof jackets");
    expect(context).toHaveLength(1);
    expect(context[0].name).toBe("commerce_agent_context");
    expect(context[0].value).toEqual({
      valueType: "StructuredValue",
      value: {
        version: "1.0.0",
        page_context_type: "srp_inline",
        page_context_data: { query: "waterproof jackets" },
      },
    });
  });

  it("includes suggestion_routing when explicitly enabled", () => {
    const context = buildSrpInlineContext("jackets", { suggestionRouting: true });
    const val = context[0].value as { valueType: "StructuredValue"; value: Record<string, unknown> };
    expect(val.value.suggestion_routing).toBe(true);
  });

  it("omits suggestion_routing when not enabled", () => {
    const context = buildSrpInlineContext("jackets");
    const val = context[0].value as { valueType: "StructuredValue"; value: Record<string, unknown> };
    expect(val.value.suggestion_routing).toBeUndefined();
  });
});
