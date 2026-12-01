"use strict";

// Pure metadata helpers: no database, gateway, logging or token transformation.
function isUsableAuthorizationToken(token) {
    return typeof token === "string" && token.length > 0 && token.length <= 4096 && !/[\s\x00-\x1f\x7f]/u.test(token);
}
function authorizationIdentifier(orderId, providerToken) {
    if (typeof orderId !== "string" || !orderId.trim() || !isUsableAuthorizationToken(providerToken)) return null;
    // Use exact stored components; never trim, split, normalize, hash or truncate.
    return orderId + "_" + providerToken;
}
module.exports = { authorizationIdentifier, isUsableAuthorizationToken };
