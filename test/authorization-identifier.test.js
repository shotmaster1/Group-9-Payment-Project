"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { fixture } = require("./helpers/payment-fixture");
const { browser, storage, waitFor, fillCheckout, fetchApplication } = require("./helpers/browser-fixture");
const { authorizationIdentifier, isUsableAuthorizationToken } = require("../server/services/authorizationIdentifier");
const { settleOrder } = require("../server/services/settlementService");
const rawToken = "SYNTHETIC_Provider_Case/+=_Reference";
const privatePattern = /\bAuthorizationToken\b|\bAuthorizationIdentifier\b|SYNTHETIC_Provider_Case|SYNTHETIC-OAUTH|4111111111111111|\b(?:CVV|ccv)\b/i;

test("identifier concatenates exact components and is opaque rather than a unique parsed key", () => {
    assert.equal(authorizationIdentifier("ORDER_A", "Provider_Δ/+=_Case"), "ORDER_A_Provider_Δ/+=_Case");
    assert.equal(authorizationIdentifier(" historic order ", "Raw_Case"), " historic order _Raw_Case");
    assert.equal(authorizationIdentifier("A_B", "C"), authorizationIdentifier("A", "B_C"));
    assert.equal(authorizationIdentifier("ORDER", "x".repeat(4096)), "ORDER_" + "x".repeat(4096));
});

test("identifier helper never fabricates values for unusable tokens or order IDs", () => {
    for (const token of [null, undefined, "", " ", "has space", "x\ny", "\0", "x".repeat(4097), 123, {}, Buffer.from("synthetic")]) {
        assert.equal(isUsableAuthorizationToken(token), false);
        assert.equal(authorizationIdentifier("ORDER", token), null);
    }
    for (const id of [null, undefined, "", " \t", 1, [], {}]) assert.equal(authorizationIdentifier(id, rawToken), null);
});

test("DB-06: section 3.4.5 saves all required fields, exact combined identifier and unchanged provider token", async t => {
    const f = fixture(t, { body: { AuthorizationToken: rawToken } }), network = fetchApplication(f);
    const responses = [];
    const saved = storage({ group9Cart: JSON.stringify([{ ProductID: 1, quantity: 2 }]) });
    const ui = browser("checkout.html", { sessionStorage: saved, fetch: async (...args) => {
        const response = await network.fetch(...args), data = await response.json();
        responses.push(data); return { ...response, json: async () => data };
    } });
    ui.runScripts(); await waitFor(() => !ui.get("pay-button").disabled); fillCheckout(ui);
    await ui.get("pay-button").click();
    const orderId = ui.get("order-id").textContent;
    assert.match(ui.get("result").textContent, /Payment authorized/);
    const row = await f.db.getAsync("SELECT * FROM PaymentAuthorizations WHERE OrderID=?", [orderId]);
    assert.equal(row.OrderID, orderId);
    assert.equal(row.AuthorizationToken, rawToken);
    assert.equal(row.AuthorizationIdentifier, orderId + "_" + rawToken);
    assert.equal(row.TransactionDateTime, new Date(f.now()).toISOString());
    assert.equal(row.AuthorizationAmount, 129.98);
    assert.equal(row.AuthExpirationDate, "2030-01-08T12:00:00Z");
    assert.equal(row.AuthorizationResult, "Success");
    assert.notEqual(row.AuthorizationToken, f.provider.calls[1].headers.Authorization.slice(7));
    for (const table of ["Orders", "PaymentAuthorizations", "OrderItems", "Settlements"]) {
        const columns = await f.db.allAsync("PRAGMA table_info(" + table + ")");
        assert.ok(columns.every(c => !/^(?:CardNumber|CVV|CCV|PAN)$/i.test(c.name)));
        const rows = await f.db.allAsync("SELECT * FROM " + table);
        assert.ok(rows.every(r => Object.values(r).every(value => value !== "4111111111111111" && value !== "123")));
    }
    assert.doesNotMatch(JSON.stringify(responses), privatePattern);
    assert.doesNotMatch(ui.get("result").textContent, privatePattern);
});

test("payment, list, detail and settlement responses exclude both private identifiers", async t => {
    const f = fixture(t, { body: { AuthorizationToken: rawToken } });
    const payment = await f.api("POST", "/", await f.payload("PRIVATE_ORDER"));
    const net = fetchApplication(f);
    const list = await (await net.fetch("/api/orders")).json();
    const detail = await (await net.fetch("/api/orders/PRIVATE_ORDER")).json();
    const settlement = await (await net.fetch("/api/settlements", { method: "POST", body: JSON.stringify({ orderId: "PRIVATE_ORDER", finalAmount: 80, underSettlementReason: "Other" }) })).json();
    for (const response of [payment.body, list, detail, settlement]) assert.doesNotMatch(JSON.stringify(response), privatePattern);
    assert.equal(list.orders[0].HasAuthorizationToken, true);
    assert.equal((await f.db.getAsync("SELECT AuthorizationIdentifier FROM PaymentAuthorizations")).AuthorizationIdentifier, "PRIVATE_ORDER_" + rawToken);
});

for (const opts of [
    { body: { Success: false, Reason: "insufficient funds" } },
    { status: 400 }, { network: "authorization" }, { invalidJson: true }
]) test("declined, rejected or unknown outcomes never receive an identifier: " + JSON.stringify(opts), async t => {
    const f = fixture(t, opts); const result = await f.api("POST", "/", await f.payload());
    assert.notEqual(result.body.status, "Authorized");
    const rows = await f.db.allAsync("SELECT AuthorizationToken,AuthorizationIdentifier FROM PaymentAuthorizations");
    assert.ok(rows.every(row => row.AuthorizationToken === null && row.AuthorizationIdentifier === null));
    assert.doesNotMatch(JSON.stringify(result.body), privatePattern);
});

for (const body of [
    { AuthorizedAmount: 80 }, { TokenExpirationDate: "2020-01-01T00:00:00Z" }, { TokenExpirationDate: "2030-01-08" }
]) test("identifier on reported approval never promotes review or permits settlement: " + JSON.stringify(body), async t => {
    const f = fixture(t, { body: { ...body, AuthorizationToken: rawToken } });
    const result = await f.api("POST", "/", await f.payload("REVIEW_ORDER"));
    assert.equal(result.body.status, "Payment Review"); assert.equal(result.body.success, false);
    const row = await f.db.getAsync("SELECT AuthorizationToken,AuthorizationIdentifier FROM PaymentAuthorizations");
    assert.deepEqual(row, { AuthorizationToken: rawToken, AuthorizationIdentifier: "REVIEW_ORDER_" + rawToken });
    await assert.rejects(settleOrder({ orderId: "REVIEW_ORDER", finalAmount: 10, underSettlementReason: "Other" }, { database: f.db, now: f.now }), { code: "ORDER_NOT_AUTHORIZED" });
    assert.doesNotMatch(JSON.stringify(result.body), privatePattern);
});

test("invalid approval token stays null and never becomes a fabricated identifier", async t => {
    const f = fixture(t, { body: { AuthorizationToken: " " } });
    const result = await f.api("POST", "/", await f.payload()); assert.equal(result.body.status, "Payment Review");
    assert.deepEqual(await f.db.getAsync("SELECT AuthorizationToken,AuthorizationIdentifier FROM PaymentAuthorizations"), { AuthorizationToken: null, AuthorizationIdentifier: null });
});

test("client-supplied raw token or identifier is rejected before calling gateway", async t => {
    const f = fixture(t), body = await f.payload();
    for (const key of ["AuthorizationIdentifier", "authorizationIdentifier", "AuthorizationToken"]) {
        const response = await f.api("POST", "/", { ...body, [key]: "FORGED" });
        assert.equal(response.status, 400);
    }
    assert.equal(f.provider.calls.length, 0);
    assert.equal((await f.db.getAsync("SELECT count(*) AS n FROM Orders")).n, 0);
});

test("concurrent duplicate requests create exactly one identifier and preserve the original", async t => {
    const f = fixture(t, { body: { AuthorizationToken: rawToken } }), body = await f.payload("ONE_ORDER");
    const results = await Promise.all([f.api("POST", "/", body), f.api("POST", "/", body)]);
    assert.deepEqual(results.map(x => x.status).sort(), [200, 409]);
    const rows = await f.db.allAsync("SELECT AuthorizationIdentifier FROM PaymentAuthorizations");
    assert.deepEqual(rows, [{ AuthorizationIdentifier: "ONE_ORDER_" + rawToken }]);
    assert.equal(f.provider.calls.filter(x => !x.oauth).length, 1);
});

for (const trigger of [
    "CREATE TRIGGER RejectAuth BEFORE INSERT ON PaymentAuthorizations BEGIN SELECT RAISE(ABORT,'synthetic'); END",
    "CREATE TRIGGER RejectStatus BEFORE UPDATE OF OrderStatus ON Orders WHEN NEW.OrderStatus='Authorized' BEGIN SELECT RAISE(ABORT,'synthetic'); END"
]) test("post-approval persistence failure rolls back token and identifier and cannot report success: " + trigger.split(' ')[2], async t => {
    const f = fixture(t, { body: { AuthorizationToken: rawToken } }); await f.db.runAsync(trigger);
    const result = await f.api("POST", "/", await f.payload());
    assert.equal(result.status, 500); assert.equal(result.body.outcome, "uncertain");
    assert.equal((await f.db.getAsync("SELECT count(*) AS n FROM PaymentAuthorizations")).n, 0);
    assert.equal((await f.db.getAsync("SELECT OrderStatus FROM Orders")).OrderStatus, "Pending");
    assert.doesNotMatch(JSON.stringify(result.body), privatePattern);
});

test("full checkout, dashboard and warehouse preserve private identifiers through final settlement", async t => {
    const f = fixture(t, { body: { AuthorizationToken: rawToken } }), network = fetchApplication(f), saved = storage();
    const store = browser("index.html", { sessionStorage: saved, fetch: network.fetch }); store.runScripts();
    await waitFor(() => store.get("products").children.length === 5);
    await store.get("products").children[0].children.find(x => x.tagName === "BUTTON").click();
    await store.get("checkoutButton").click();
    const checkout = browser("checkout.html", { sessionStorage: saved, fetch: network.fetch }); checkout.runScripts();
    await waitFor(() => !checkout.get("pay-button").disabled); fillCheckout(checkout); await checkout.get("pay-button").click();
    const id = checkout.get("order-id").textContent;
    const before = await f.db.getAsync("SELECT * FROM PaymentAuthorizations");
    const dashboard = browser("orders.html", { fetch: network.fetch }); dashboard.get("sortOrder").value = "newest"; dashboard.runScripts();
    await waitFor(() => dashboard.get("ordersTableBody").children[0]?.children.length === 10);
    const row = dashboard.get("ordersTableBody").children[0]; assert.equal(row.children[7].textContent, "Available");
    assert.doesNotMatch(row.textContent, privatePattern); await row.children[9].children[0].click();
    const warehouse = browser("warehouse.html", { search: "?orderId=" + encodeURIComponent(id), fetch: network.fetch }); warehouse.runScripts();
    await waitFor(() => !warehouse.get("settlementSubmitButton").disabled);
    warehouse.get("finalAmount").value = "40"; await warehouse.get("finalAmount").dispatch("input");
    warehouse.get("underSettlementReason").value = "Partial fulfillment"; await warehouse.get("settlementForm").dispatch("submit");
    assert.equal(warehouse.get("confirmation").hidden, false); assert.match(warehouse.get("confirmationDetails").textContent, /Settled/);
    assert.doesNotMatch(warehouse.get("confirmationDetails").textContent, privatePattern);
    assert.deepEqual(await f.db.getAsync("SELECT * FROM PaymentAuthorizations"), before);
    const detail = await (await network.fetch("/api/orders/" + encodeURIComponent(id))).json();
    assert.equal(detail.order.Settlements[0].UnderSettlementReason, "Partial fulfillment");
    assert.doesNotMatch(JSON.stringify(detail), privatePattern);
});
