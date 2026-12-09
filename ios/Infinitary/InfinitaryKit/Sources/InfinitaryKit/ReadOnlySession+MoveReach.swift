import Foundation

/// The phone's side of a move's reach check (docs/ios.md, "Moving the first mate").
extension ReadOnlySession {
    /// The pinned dial a move's reach check and Try it share: direct, and through this app's Tailscale too for a
    /// tailnet address while it is on, as the phone itself would reach that computer.
    var moveReachDial: PhoneMoveReach.Dial {
        let phone = dialPhone
        let tailscale = (tailscaleEnabledProvider?() ?? false) ? tailscaleProxyProvider : nil
        return { address, pin in
            async let direct = PinnedHandshake.dial(address, pin: pin, phone: phone)
            guard let tailscale, PhoneTailscaleRoutePolicy.isTailscaleAddress(address),
                  let proxy = await tailscale() else { return await direct }
            let proxied = await PinnedHandshake.dial(address, pin: pin, phone: phone, proxy: proxy)
            let first = await direct
            if first == nil || proxied == nil { return nil }
            return first == .otherKey || proxied == .otherKey ? .otherKey : first
        }
    }

    /// Answers the home's reach check: every address dialed at once, pinned to the key the home sent. A lost answer is
    /// not sent again; the home reads this phone as not checked.
    func answerReach(_ ask: PhoneMoveReach.Ask) {
        let dial = moveReachDial
        Task {
            let args = await PhoneMoveReach.answer(ask, dial: dial)
            _ = try? await request(.viewAnswer, args: args, as: PhoneJSON.self)
        }
    }
}
