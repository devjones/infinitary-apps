import XCTest

/// The tasks-rest part (scripts/phone-test-plan.ts): its test and the steps only it takes.
extension PhoneJourney {
    /// INF-7344, the captain: "waits on a clock should count. my own put off should not". Started work only someone
    /// outside can move lists last in Working under Waiting on others, and the captain's own put-off under Put off by
    /// you, as on the Mac. Data: three started tasks (tests/helpers/phoneTasksRest.ts), one the crew still moves, one
    /// waiting on a caterer its crewmate declared outside, one the captain put off until their word.
    /// The moving task is high priority, so its row draws the high mark and its label ends naming High.
    /// Completion: Tasks lists the moving task, then the Waiting on others sub-line over the caterer's task, then the Put
    /// off by you sub-line over the put-off task, photographed in both appearances.
    func testTasksRestAtWorkingsEnd() async throws {
        try await launchJoined()
        let fixture = try await home("tasks-rest-fixture")
        func id(_ name: String) throws -> String { try XCTUnwrap(fixture[name] as? String, "\(fixture)") }
        let words = try XCTUnwrap(fixture["words"] as? [String: String], "\(fixture)")
        let counted = app.buttons["task-\(try id("counted"))"]
        let others = app.buttons["task-\(try id("others"))"]
        let you = app.buttons["task-\(try id("you"))"]
        let othersLine = app.staticTexts["subline-others"], youLine = app.staticTexts["subline-you"]

        tab("Tasks")
        let list = app.scrollViews["tasks-list"]
        XCTAssertTrue(list.waitForPresence(timeout: 10), app.debugDescription)
        for element in [counted, othersLine, others, youLine, you] {
            XCTAssertTrue(element.waitForPresence(timeout: 20), "\(element) lists in Working\n\(fixture)\n\(app.debugDescription)")
        }
        XCTAssertEqual(othersLine.label, words["others"])
        XCTAssertEqual(youLine.label, words["you"])
        // The approved priority plan: the high priority moving task's row names its priority as the Mac's row does;
        // its drawn mark is hidden from the row's label, so the pictures show it.
        XCTAssertTrue(counted.label.hasSuffix(", " + (try XCTUnwrap(words["high"]))), "\(counted.label) names High")
        revealForProbe(you, in: list)
        let order = [counted, othersLine, others, youLine, you].map(\.frame.minY)
        XCTAssertEqual(order, order.sorted(), "The moving task, then each sub-line over its task\n\(app.debugDescription)")
        try await appearances("tasks-rest", showing: list)
    }
}
