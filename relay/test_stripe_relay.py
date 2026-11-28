import json

from stripe_relay import WORKSPACE, envelopes_for, relay


def pi_event(livemode=True, amount: object = 2000, **extra):
    return {"id": "evt_1", "type": "payment_intent.succeeded", "livemode": livemode, "created": 1796000000,
            "data": {"object": {"id": "pi_1", "amount": amount, "amount_received": amount, "currency": "thb", **extra}}}


def refund_event(status="succeeded", refund_id="re_1", amount=500, kind="refund.updated"):
    return {"id": f"evt_{refund_id}_{status}", "type": kind, "livemode": True, "created": 1796000100,
            "data": {"object": {"id": refund_id, "payment_intent": "pi_1", "amount": amount, "currency": "thb",
                                "status": status, "charge": "ch_1"}}}


def test_live_payment_becomes_the_payment_cell_envelope():
    [env] = envelopes_for(pi_event())
    assert env["type"] == "payment.intent.succeeded"
    assert env["id"] == "payment.intent.succeeded:stripe:pi_1"
    assert env["occurred_at"] == "2026-11-30T00:53:20Z"
    assert env["data"] == {"workspace_id": WORKSPACE, "intent_id": "pi_1", "amount": 2000, "currency": "thb",
                           "provider": "stripe"}


def test_test_mode_unknown_types_and_bad_amounts_are_skipped():
    assert envelopes_for(pi_event(livemode=False)) == []
    assert envelopes_for({**pi_event(), "type": "checkout.session.completed"}) == []
    assert envelopes_for(pi_event(amount=0)) == []
    assert envelopes_for(pi_event(amount="2000")) == []


def test_only_a_succeeded_refund_counts_once_per_refund_id():
    assert envelopes_for(refund_event(status="pending", kind="refund.created")) == []
    assert envelopes_for(refund_event(status="failed")) == []
    [created] = envelopes_for(refund_event(kind="refund.created"))
    [updated] = envelopes_for(refund_event())
    assert created["id"] == updated["id"] == "payment.refund.succeeded:stripe:re_1"
    [partial] = envelopes_for(refund_event(refund_id="re_2", amount=1000))
    assert partial["data"] == {"workspace_id": WORKSPACE, "intent_id": "pi_1", "refund_id": "re_2",
                               "amount": 1000, "currency": "thb"}
    assert partial["causation_id"] == "payment.intent.succeeded:stripe:pi_1"
    # charge.refunded is no proof of a returned payment (PromptPay refunds are asynchronous).
    assert envelopes_for({**refund_event(), "type": "charge.refunded"}) == []


def test_relay_publishes_once_and_marks_only_after_publish():
    store = {"bronze/stripe/a.json": json.dumps(pi_event()).encode(),
             "bronze/stripe/b.json": json.dumps(pi_event(livemode=False)).encode(),
             "bronze/stripe/c.json": b"not json"}
    published, marked = [], []
    sent: set[str] = set()
    counts = relay(store, sent, store.__getitem__, lambda k, v: published.append((k, v["id"])), marked.append)
    assert counts == {"events_seen": 3, "published": 1, "already_sent": 0, "skipped": 1, "unreadable": 1,
                      "files_done": 0}
    assert published == [("pi_1", "payment.intent.succeeded:stripe:pi_1")]
    assert marked == ["payment.intent.succeeded:stripe:pi_1"]

    again = relay(store, sent, store.__getitem__, lambda k, v: published.append(k), marked.append)
    assert again["published"] == 0 and again["already_sent"] == 1


def test_a_failed_publish_leaves_no_marker():
    store = {"bronze/stripe/a.json": json.dumps(pi_event()).encode()}
    marked = []

    def boom(_k, _v):
        raise TimeoutError("broker did not acknowledge")

    try:
        relay(store, set(), store.__getitem__, boom, marked.append)
    except TimeoutError:
        pass
    assert marked == []


def test_files_already_done_are_not_read_again():
    store = {"bronze/stripe/2026/11/29/evt_a.json": json.dumps(pi_event()).encode()}
    reads, seen_marks = [], []

    def read(key):
        reads.append(key)
        return store[key]

    seen: set[str] = set()
    relay(store, set(), read, lambda k, v: None, lambda e: None, seen, seen_marks.append)
    assert seen_marks == ["2026/11/29/evt_a.json"]
    counts = relay(store, set(), read, lambda k, v: None, lambda e: None, seen, seen_marks.append)
    assert counts["files_done"] == 1 and counts["published"] == 0 and len(reads) == 1


def test_a_refund_seen_twice_is_published_once():
    store = {"bronze/stripe/a.json": json.dumps(refund_event(kind="refund.created")).encode(),
             "bronze/stripe/b.json": json.dumps(refund_event()).encode()}
    published = []
    counts = relay(store, set(), store.__getitem__, lambda k, v: published.append(v["id"]), lambda e: None)
    assert published == ["payment.refund.succeeded:stripe:re_1"] and counts["already_sent"] == 1
