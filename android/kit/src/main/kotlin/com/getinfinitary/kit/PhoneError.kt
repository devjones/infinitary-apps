package com.getinfinitary.kit

/** Why something the phone asked failed, in the words the person reads (the iPhone kit's `PhoneError`). */
sealed class PhoneError(private val words: () -> String) : Exception() {
    override val message: String get() = words()

    data object DamagedLink : PhoneError({ PhoneMessages.`phoneJoinLinkDamaged`() })
    data object UnsupportedLink : PhoneError({ PhoneMessages.`phoneJoinLinkUnsupported`() })
    data object WrongMac : PhoneError({ PhoneMessages.`phoneJoinWrongComputer`() })
    data object Unavailable : PhoneError({ PhoneMessages.`phoneJoinUnavailable`() })
    data object InvalidReply : PhoneError({ PhoneMessages.`phoneJoinInvalidReply`() })

    /** A change was sent and its result never came back, so its outcome is unknown. */
    data object Unconfirmed : PhoneError({ PhoneMessages.`phoneJoinUnconfirmed`() })

    class Refused(val reason: String) : PhoneError({ reason })
}
