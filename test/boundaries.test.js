import assert from "node:assert/strict";
import { medianOf } from "../blocks/price-oracle.js";
assert.throws(() => medianOf([]), /no prices/);
const prices = Array.from({length: 10000}, (_, i) => 10000 - i);
assert.equal(medianOf(prices), 5000.5);
assert.equal(prices[0], 10000);
assert.equal(medianOf([...prices, 5000]), 5000);
