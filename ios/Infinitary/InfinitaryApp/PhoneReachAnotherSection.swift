import InfinitaryKit
import SwiftUI

/// Reach it at another address on Settings' Your computer page while the computer is out of reach (docs/ios.md,
/// "Moving the first mate"), as a computer's own window offers it under its Controlling row: the
/// typed address is dialed once, pinned to the kept key, and kept first only when that computer answered there.
struct PhoneReachAnotherSection: View {
    let session: ReadOnlySession
    @State private var typed = ""
    @State private var trying = false
    @State private var said: (text: String, reached: Bool)?
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: PhoneTheme.space2) {
            Text(PhoneMessages.phoneReachHeading(name: session.mac.name))
                .font(PhoneFont.headline).foregroundStyle(PhoneTheme.text)
                .accessibilityAddTraits(.isHeader)
            Text(PhoneMessages.phoneReachHint(name: session.mac.name, port: String(PhoneContract.connectionPort)))
            TextField(PhoneMessages.phoneReachPlaceholder(), text: $typed)
                .textFieldStyle(.phone).keyboardType(.URL)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .submitLabel(.go).onSubmit(tryIt)
                .focused($focused)
                .accessibilityLabel(PhoneMessages.phoneReachLabel(name: session.mac.name))
                .accessibilityIdentifier("reach-another-address")
            PhoneChoiceRow {
                Button(trying ? PhoneMessages.phoneReachTrying() : PhoneMessages.phoneReachTry(), action: tryIt)
                    .buttonStyle(PhoneChoiceStyle(.secondary))
                    .disabled(trying || typed.trimmingCharacters(in: .whitespaces).isEmpty)
                    .accessibilityIdentifier("reach-another-try")
            }
            if let said {
                Text(said.text).foregroundStyle(said.reached ? PhoneTheme.text : PhoneTheme.warning)
                    .accessibilityIdentifier("reach-another-said")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .font(PhoneFont.callout).foregroundStyle(PhoneTheme.secondary)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("reach-another")
        // Words about an address typed before go once the text changes.
        .onChange(of: typed) { said = nil }
    }

    private func tryIt() {
        guard !trying, !typed.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        // On an iPhone the keyboard covers the words below Try it, so it goes down before they come.
        trying = true; said = nil; focused = false
        let name = session.mac.name
        Task {
            let outcome = await session.reachAt(typed)
            trying = false
            switch outcome {
            case .notAnAddress: said = (PhoneMessages.phoneReachNotAddress(), false)
            case .reached(let at): said = (PhoneMessages.phoneReachReached(address: at, name: name), true)
            case .otherKey(let at): said = (PhoneMessages.phoneReachOtherKey(address: at, name: name), false)
            case .noAnswer(let at): said = (PhoneMessages.phoneReachNoAnswer(address: at), false)
            }
        }
    }
}
