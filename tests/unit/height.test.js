import test from 'node:test';
import assert from 'node:assert/strict';

import { feetInchesLabel, heightsDecimalFeet, heightsFeetInches, questionnaireHeightCm } from '../../src/utils/height.js';

test('the ft/in wheel runs 4\'0" to 8\'0" with 10 and 11 inches in every foot', () => {
  const values = heightsFeetInches();
  assert.equal(values.length, 49);
  assert.equal(values[0], `4'0"`);
  assert.equal(values.at(-1), `8'0"`);
  const at = (v) => values.indexOf(v);
  assert.deepEqual(values.slice(at(`4'9"`), at(`4'9"`) + 4), [`4'9"`, `4'10"`, `4'11"`, `5'0"`]);
  assert.deepEqual(values.slice(at(`5'9"`), at(`5'9"`) + 4), [`5'9"`, `5'10"`, `5'11"`, `6'0"`]);
  assert.ok(!values.some((v) => /\./.test(v)), 'no decimal values');
});

test('labels are feet and inches, never decimal feet', () => {
  assert.equal(feetInchesLabel(70), `5'10"`);
  assert.equal(feetInchesLabel(71), `5'11"`);
  assert.equal(feetInchesLabel(72), `6'0"`);
});

test('ft/in answers convert exactly: (ft x 12 + in) x 2.54', () => {
  assert.equal(questionnaireHeightCm(`5'10"`), 70 * 2.54);
  assert.equal(questionnaireHeightCm(`4'11"`), 59 * 2.54);
  assert.equal(Math.round(questionnaireHeightCm(`5'10"`)), 178);
  assert.equal(questionnaireHeightCm(`5'12"`), null, 'inches above 11 are not a height');
});

test('older decimal-feet answers keep their meaning', () => {
  assert.equal(Math.round(questionnaireHeightCm('5.6')), 171);
  assert.equal(Math.round(questionnaireHeightCm('5.7')), 174);
  assert.equal(Math.round(questionnaireHeightCm(5.7)), 174);
  assert.equal(heightsDecimalFeet().length, 41);
});

test('nothing usable gives null', () => {
  assert.equal(questionnaireHeightCm(null), null);
  assert.equal(questionnaireHeightCm(undefined), null);
  assert.equal(questionnaireHeightCm('tall'), null);
});
