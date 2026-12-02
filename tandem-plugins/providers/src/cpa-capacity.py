#!/usr/bin/python3
"""Read-only, inspectable CPA cold-conversation allocation estimates.

Never writes auth files, routing priorities, weights, credentials, or session bindings.
Weights are recommendations for a caller which persists the chosen account per conversation.
"""
import argparse
import datetime as dt
import json
import math
from pathlib import Path

UTC = dt.timezone.utc

def parse_time(value):
    if not isinstance(value, str):
        raise ValueError('missing timestamp')
    result = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    if result.tzinfo is None:
        raise ValueError('timestamp must include timezone')
    return result


def estimate(account, now, active_hours_per_day=14, horizon_hours=48,
             weekly_percent_per_full_5h=10, max_age_seconds=900):
    """Approximate unused weekly budget / capacity before reset, with 5h headroom.

    The conversion is explicitly an estimate, not a provider-plan guarantee. Callers
    may supply measured weekly-percent consumed by a full 5h window. The first
    version has no reliable historical conversion and therefore marks it uncalibrated.
    """
    base = {k: account[k] for k in ('account', 'prefix')}
    base['pool_priority'] = account.get('pool_priority', 0)
    try:
        if not 0 < active_hours_per_day <= 24 or not 0 < horizon_hours <= 168:
            raise ValueError('invalid activity horizon')
        if not 0 < weekly_percent_per_full_5h <= 100:
            raise ValueError('invalid conversion')
        five, week = account['five_hour_used'], account['seven_day_used']
        if any(isinstance(x, bool) or not isinstance(x, (int, float)) or not math.isfinite(x)
               or not 0 <= x <= 100 for x in (five, week)):
            raise ValueError('invalid utilization')
        checked = parse_time(account['checked_at'])
        age = (now - checked).total_seconds()
        reset = parse_time(account['seven_day_resets_at'])
        reset_hours = (reset - now).total_seconds() / 3600
        if age < -60 or age > max_age_seconds or account.get('http_status') != 200:
            return {**base, 'weight': 0, 'eligible': False, 'reason': 'stale-or-failed-usage'}
        if reset_hours <= 0:
            return {**base, 'weight': 0, 'eligible': False, 'reason': 'reset-passed-needs-refresh'}
        if five >= 100 or week >= 100:
            return {**base, 'weight': 0, 'eligible': False, 'reason': 'quota-exhausted'}
        horizon = min(reset_hours, horizon_hours)
        active_hours = horizon * active_hours_per_day / 24
        current_5h_fraction = (100 - five) / 100
        # Average daily active-hours gives an intentionally approximate window count.
        windows = max(current_5h_fraction, active_hours / 5)
        capacity = max(0.1, windows * weekly_percent_per_full_5h)
        weekly_remaining = 100 - week
        pressure = weekly_remaining / capacity
        # Smooth weighting, not a hard reset-time sort. Available accounts retain weight.
        score = (1 + min(pressure, 20)) * math.sqrt(current_5h_fraction)
        weight = max(1, round(score * 100))
        return {**base, 'eligible': True, 'weight': weight,
                'five_hour_remaining_percent': round(100 - five, 3),
                'weekly_remaining_percent': round(weekly_remaining, 3),
                'weekly_resets_at': reset.isoformat(),
                'reset_in_hours': round(reset_hours, 3),
                'estimated_active_hours_before_reset': round(active_hours, 3),
                'estimated_full_5h_windows': round(windows, 3),
                'estimated_weekly_percent_capacity': round(capacity, 3),
                'unused_budget_pressure': round(pressure, 4),
                'weekly_percent_per_full_5h': weekly_percent_per_full_5h,
                'estimate_calibrated': False,
                'reason': 'remaining-budget-vs-approximate-capacity'}
    except (KeyError, ValueError, TypeError):
        return {**base, 'weight': 0, 'eligible': False, 'reason': 'invalid-usage-or-settings'}


class SafeParser(argparse.ArgumentParser):
    def error(self, message):
        print(json.dumps({'state': 'not-configured', 'reason': 'explicit-inventory-and-state-required', 'accounts': []}))
        raise SystemExit(2)


def read_document(path):
    if path.stat().st_size > 2 * 1024 * 1024:
        raise ValueError('input-too-large')
    value = json.loads(path.read_text())
    if not isinstance(value, dict):
        raise ValueError('invalid-input')
    return value


def safe_id(value):
    return isinstance(value, str) and 0 < len(value) <= 256 and not any(ord(char) < 32 for char in value)


def main():
    parser = SafeParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--inventory', type=Path, required=True)
    parser.add_argument('--state', type=Path, required=True)
    parser.add_argument('--now')
    parser.add_argument('--active-hours-per-day', type=float, default=14)
    parser.add_argument('--weekly-percent-per-full-5h', type=float, default=10)
    args = parser.parse_args()
    try:
        inventory = read_document(args.inventory)
        state = read_document(args.state)
        if inventory.get('version') != 1 or not isinstance(inventory.get('accounts'), list) or not isinstance(state.get('accounts'), dict):
            raise ValueError('invalid-input')
        now = parse_time(args.now) if args.now else dt.datetime.now(UTC)
        accounts, ids, routes = [], set(), set()
        for binding in inventory['accounts']:
            if not isinstance(binding, dict) or not safe_id(binding.get('id')) or not safe_id(binding.get('routeAccount')):
                raise ValueError('invalid-inventory')
            account_id, prefix = binding['id'], binding['routeAccount']
            if account_id in ids or prefix in routes:
                raise ValueError('duplicate-inventory')
            ids.add(account_id)
            routes.add(prefix)
            if binding.get('disabled') is True:
                continue
            usage = state['accounts'].get(account_id, {})
            if not isinstance(usage, dict):
                usage = {}
            priority = binding.get('poolPriority', usage.get('pool_priority', 0))
            if isinstance(priority, bool) or not isinstance(priority, (int, float)) or not math.isfinite(priority):
                raise ValueError('invalid-priority')
            # Only selected usage scalars enter the estimator; no auth file, email or path lookup exists.
            item = {key: usage[key] for key in ('five_hour_used', 'seven_day_used', 'checked_at', 'seven_day_resets_at', 'http_status') if key in usage}
            item.update(account=account_id, prefix=prefix, pool_priority=priority)
            accounts.append(estimate(item, now, args.active_hours_per_day,
                                     weekly_percent_per_full_5h=args.weekly_percent_per_full_5h))
        if not accounts:
            print(json.dumps({'state': 'not-configured', 'reason': 'empty-configured-inventory', 'accounts': []}))
            return 2
        total = sum(item['weight'] for item in accounts)
        for item in accounts:
            item['cold_conversation_share'] = round(item['weight'] / total, 4) if total else 0
        print(json.dumps({'checked_at': now.isoformat(), 'read_only': True,
                          'session_binding': 'caller-must-persist-prefix-per-conversation',
                          'accounts': sorted(accounts, key=lambda item: item['account'])}, indent=2))
        return 0
    except (OSError, ValueError, TypeError, KeyError):
        print(json.dumps({'state': 'unavailable', 'reason': 'invalid-inventory-or-usage-snapshot', 'accounts': []}))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
