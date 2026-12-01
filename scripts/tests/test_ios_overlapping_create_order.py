from pathlib import Path
import unittest

from test_ios_completion_busy import member

ROOT = Path(__file__).resolve().parents[2]


class OverlappingCreateSortOrderTests(unittest.TestCase):
    def test_create_requests_server_assigned_sort_order(self):
        source = (ROOT / "ios/Shared/ReminderStore.swift").read_text()
        create = member(source, "func createAcknowledged(")
        self.assertNotIn("+ pendingCreates", create)
        self.assertNotIn("nextOrder", create)
        self.assertNotIn(r"\.sortOrder", create)
        self.assertNotIn("let sortOrder:", create)
        self.assertIn('case sortOrder = "sort_order"', create)
        self.assertIn("encodeNil(forKey: .sortOrder)", create)
        self.assertIn("CreateBody(id: id, text: trimmed, userID: ownerID)", create)
        self.assertLess(create.index("pendingCreates += 1"), create.index("loadFreshSession"))
        self.assertLess(create.index("pendingCreates += 1"), create.index("requestData"))
        self.assertIn("defer { pendingCreates -= 1 }", create)
        tests = (ROOT / "ios/Tests/ReminderStoreReorderTests.swift").read_text()
        proof = member(tests, "func testOverlappingCreatesRequestServerAssignedSortOrders(")
        self.assertIn("requestsServerAppend", proof)
        self.assertIn("XCTAssertEqual(requests, [true, true])", proof)
        self.assertLess(proof.index("await fulfillment(of: [secondStarted]"),
                        proof.index("network.requestsServerAppend"))
        self.assertLess(proof.index("network.requestsServerAppend"), proof.index("network.finish"))
        payload_check = member(tests, "func requestsServerAppend(")
        self.assertIn('["sort_order"] is NSNull', payload_check)
        self.assertNotIn("XCTAssertEqual(try await", proof)
        self.assertIn("let firstBoard", proof)


if __name__ == "__main__":
    unittest.main()
