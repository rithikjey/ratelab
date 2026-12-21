# RateLab: production ramp simulator

**Live demo:** https://rithikjey.github.io/ratelab

RateLab finds the cheapest way to hit a target production rate on an aerospace or
defense assembly line, shows where the bottleneck moves as you scale, and how likely
the line is to deliver every month. It is a discrete-event simulation that runs
entirely in the browser: uploaded data never leaves the user's computer.

## What it does
- Simulates months of production with variation, breakdowns, test yield and rework,
  batch ovens, subassemblies that must meet, supply shortages, learning curves,
  product mix and changeovers, staffing by shift, absenteeism, overtime, transport
  time and limited space between stations.
- Shows output vs. a monthly rate plan, the bottleneck (or when supply, not capacity,
  is the limit), a station-by-month capacity plan with order-by dates, cost-ranked
  plans, an auto-plan that walks the bottleneck, and which inputs matter most.
- Loads company data: ERP/MES routing exports with a column mapper, supplier
  on-time delivery, raw time studies and monthly actuals for validation.
- Simple view for supervisors and planners; Detailed view for engineers.

## Files
| File | What it is |
|---|---|
| `index.html` | The full app, one self-contained page |
| `engine.js` | The simulation engine (same code as in the page), testable in Node |
| `example_data/` | ERP-style routing exports and a supplier scorecard to try the uploads |
| `python/` | The original Python/SimPy model and JSON line configs |

## Verification
The engine matches hand calculations for simple lines (exact for fixed times, within
about 1% with rework, product mix, changeovers, staffing and absenteeism), and output,
flow time and work-in-process satisfy Little's law.

## Data
All numbers in the sample lines are illustrative assumptions, not company data.
No proprietary or export-controlled information is used. The drone sample's
1,200/month target reflects AeroVironment's publicly announced Switchblade
production goal.

Contact: rjeyara@ncsu.edu · Icons: Tabler Icons (MIT)
