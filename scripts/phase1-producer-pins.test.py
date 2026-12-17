"""Negative controls for the exact fence362 failure; admitted producer stays unchanged."""
import hashlib
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "admitted_tests", Path(__file__).with_name("ci") / "verified-bundle-proof.test.py")
admitted = importlib.util.module_from_spec(spec)
spec.loader.exec_module(admitted)


class EventPins(unittest.TestCase):
    def test_stale_event_base_wrong_head_and_extra_parent_are_refused(self):
        # The existing integration fixture exercises the entire preinstall producer,
        # with a content-addressed commit object, checksum-verified runtime fixture,
        # and event base b*40 / head a*40. None of these mismatches may issue proof.
        for base, head, extra in [
            ("c" * 40, "a" * 40, False),
            ("b" * 40, "c" * 40, False),
            ("b" * 40, "a" * 40, True),
        ]:
            with self.subTest(base=base, head=head, extra_parent=extra):
                raw, oid = admitted.synthetic_merge(base, head)
                if extra:
                    raw = raw.replace(b"\nauthor ", b"\nparent " + b"d" * 40 + b"\nauthor ", 1)
                    oid = hashlib.sha1(b"commit " + str(len(raw)).encode() + b"\0" + raw).hexdigest()
                with patch.object(admitted, "synthetic_merge", return_value=(raw, oid)):
                    with self.assertRaisesRegex(ValueError, "tested_merge_parents_mismatch"):
                        admitted.ProducerGuards().run_order_fixture(False)


if __name__ == "__main__":
    unittest.main()
