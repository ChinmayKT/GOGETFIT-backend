import test from 'node:test';
import assert from 'node:assert/strict';

import { BODY_MEASUREMENTS } from '../../src/constants/body-metrics-definition.js';
import { WEEKLY_MEASUREMENTS } from '../../src/constants/weekly-update-definition.js';
import { MEASUREMENT_RANGE_MESSAGE, isMeasurementInRange } from '../../src/constants/measurement-limits.js';
import { validateMeasurement } from '../../src/validators/body-metrics.validator.js';
import { validateWeeklyMeasurement } from '../../src/validators/weekly-update.validator.js';

const REJECTED = [-1, -0.01, -1e9, 200.0001, 201, 6060606060, Number.MAX_VALUE];
const ACCEPTED = [0, 0.5, 38.3, 199.99, 200];

test('the shared rule: 0 to 200 cm, both inclusive', () => {
  for (const v of ACCEPTED) assert.equal(isMeasurementInRange(v), true, String(v));
  for (const v of REJECTED) assert.equal(isMeasurementInRange(v), false, String(v));
  assert.equal(MEASUREMENT_RANGE_MESSAGE, 'Please enter a measurement between 0 and 200 cm.');
});

test('exactly the eight circumference measurements are range-checked, in both forms', () => {
  const circumference = ['neck', 'chest', 'rightArm', 'leftArm', 'waist', 'hips', 'rightThigh', 'leftThigh'];
  assert.deepEqual(BODY_MEASUREMENTS.filter((m) => m.rangeChecked).map((m) => m.key), circumference);
  assert.deepEqual(WEEKLY_MEASUREMENTS.filter((m) => m.rangeChecked).map((m) => m.appKey), circumference);
  for (const m of [...BODY_MEASUREMENTS, ...WEEKLY_MEASUREMENTS].filter((x) => x.rangeChecked)) assert.equal(m.unit, 'cm');
});

const rejectsWithMessage = (fn, field) =>
  assert.throws(fn, (err) => err.statusCode === 400 && err.code === 'VALIDATION_ERROR'
    && err.message === MEASUREMENT_RANGE_MESSAGE && err.details?.field === field);

test('Body Metrics: negatives and values above 200 cm are refused; 0 and 200 pass; weight, age, height untouched', () => {
  for (const m of BODY_MEASUREMENTS.filter((x) => x.rangeChecked)) {
    for (const v of REJECTED) rejectsWithMessage(() => validateMeasurement(m.key, v), m.key);
    for (const v of ACCEPTED) assert.equal(validateMeasurement(m.key, v), v);
  }
  assert.equal(validateMeasurement('weight', 412), 412);
  assert.equal(validateMeasurement('height', 205), 205);
  assert.equal(validateMeasurement('age', 30), 30);
});

test('Weekly Update: negatives and values above 200 cm are refused; 0 and 200 pass; weight untouched', () => {
  for (const def of WEEKLY_MEASUREMENTS.filter((x) => x.rangeChecked)) {
    for (const v of REJECTED) rejectsWithMessage(() => validateWeeklyMeasurement(def, v), def.key);
    for (const v of ACCEPTED) assert.equal(validateWeeklyMeasurement(def, v), v);
  }
  const weight = WEEKLY_MEASUREMENTS.find((m) => m.key === 'weightKg');
  assert.equal(validateWeeklyMeasurement(weight, 412.75), 412.75);
});
