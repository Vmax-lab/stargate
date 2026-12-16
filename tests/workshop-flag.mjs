// The workshop's browser entries are switched off (dist/workshop-flag.js). Tests of the kept
// workshop code serve the switch turned on, so it keeps working for the day it comes back.
export const WORKSHOP_ON='export const WORKSHOP_ENABLED=true;\n';
export const enableWorkshop=target=>target.route('**/workshop-flag.js',route=>route.fulfill({contentType:'text/javascript',body:WORKSHOP_ON}));
