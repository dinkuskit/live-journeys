import assert from "node:assert/strict";
import test from "node:test";
import { card, el, homepage, loadHelpers, product, world } from "./fixtures/homepage-reuse.mjs";

test("a homepage retry stays on the product id the Shop list first showed", async () => {
  const learned = { id: "learned-id", name: product.name, price: "$9.00", href: "/products/learned", photo: "/_image/learned.jpg" };
  const namesake = { id: "other-id", name: product.name, price: "$12.00", href: "/products/other", photo: "/_image/other.jpg" };
  let loads = 0;
  const w = world({
    pages(pathname) {
      loads += 1;
      const shown = loads === 1 ? learned : namesake;
      return { status: 200, dom: homepage({ cards: [card(shown)] }) };
    },
  });
  const { storeShows } = loadHelpers(w);
  const state = { id: "", name: product.name, cents: 1200, hasPhoto: false, photoHash: "", productPath: "" };
  const result = await storeShows(w.page(), state);
  assert.match(result.problems.join("\n"), /the Shop list doesn't list it/);
  assert.equal(state.id, "learned-id");
  assert.ok(loads > 1);
});

test("an error beside an empty Shop marker is not the product being absent", async () => {
  const dom = el("html", {}, [el("main", {}, [el("section", { "data-commerce-catalog": "" }, [
    el("p", { "data-commerce-empty": "" }, [], "No products yet"),
    el("div", { role: "alert" }, [], "Couldn't load the shop"),
  ])])]);
  const w = world({ pages: () => ({ status: 200, dom }) });
  const { storeHides } = loadHelpers(w);
  const result = await storeHides(w.page(), { id: "gone", name: product.name, productPath: "" });
  assert.match(result.problems.join("\n"), /Couldn't load the shop/);
});

test("a Shop list that says it has no products counts as the product being absent", async () => {
  const w = world({ pages: () => ({ status: 200, dom: homepage() }) });
  const { storeHides } = loadHelpers(w);
  const result = await storeHides(w.page(), { id: "gone", name: product.name, productPath: "" });
  assert.deepEqual(result.problems, []);
});
