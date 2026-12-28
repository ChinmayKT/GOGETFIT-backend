/**
 * THE body-measurement range rule, shared by Body Metrics and Weekly Update.
 *
 * Every circumference measurement entered in centimetres (neck, chest, arms,
 * waist, hips, thighs) must be between 0 and 200 cm, both inclusive: no
 * negative values, nothing above 200. Weight (kg), age and height are not
 * covered - they have their own units and checks.
 */
export const MEASUREMENT_MIN_CM = 0;
export const MEASUREMENT_MAX_CM = 200;
export const MEASUREMENT_RANGE_MESSAGE = 'Please enter a measurement between 0 and 200 cm.';

export const isMeasurementInRange = (value) => value >= MEASUREMENT_MIN_CM && value <= MEASUREMENT_MAX_CM;
