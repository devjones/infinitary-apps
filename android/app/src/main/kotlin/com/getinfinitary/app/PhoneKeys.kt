package com.getinfinitary.app

import android.content.pm.PackageManager
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import com.getinfinitary.kit.PhoneIdentity
import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.util.Date
import javax.security.auth.x500.X500Principal

/**
 * The phone's own P-256 key, which the computer pins when the phone joins: made once in Android Keystore, in StrongBox
 * where the phone has it, and never leaving it. Keystore signs the key's own self-signed certificate, which the phone
 * presents over TLS; the computer trusts the key, not the certificate's name or dates.
 */
class PhoneKeys(private val context: Context) : PhoneIdentity {
    private val store by lazy { KeyStore.getInstance(STORE).apply { load(null) } }

    override val privateKey: PrivateKey get() = entry().privateKey
    override val certificate: X509Certificate get() = entry().certificate as X509Certificate

    /** Whether the key lives in StrongBox, the phone's separate security chip, for the record and the tests. */
    val strongBox: Boolean get() = runCatching {
        val factory = java.security.KeyFactory.getInstance(privateKey.algorithm, STORE)
        val info = factory.getKeySpec(privateKey, android.security.keystore.KeyInfo::class.java)
        if (android.os.Build.VERSION.SDK_INT >= 31) info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX else false
    }.getOrDefault(false)

    @Synchronized
    private fun entry(): KeyStore.PrivateKeyEntry =
        store.getEntry(ALIAS, null) as? KeyStore.PrivateKeyEntry ?: make().let { store.getEntry(ALIAS, null) as KeyStore.PrivateKeyEntry }

    private fun make() {
        val strong = context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)
        try {
            generate(strong)
        } catch (error: StrongBoxUnavailableException) {
            // A phone can name StrongBox and still refuse a key there; the phone's trusted environment holds it instead.
            generate(false)
        }
    }

    private fun generate(strongBox: Boolean) {
        val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            // TLS 1.3 signs a hash Android's TLS stack has already taken, so the key also signs with no digest of its own.
            .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256)
            .setCertificateSubject(X500Principal("CN=Infinitary phone"))
            .setCertificateSerialNumber(BigInteger.ONE)
            .setCertificateNotBefore(Date(0))
            .setCertificateNotAfter(Date(4_102_444_800_000))
            .setIsStrongBoxBacked(strongBox)
            .build()
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE).apply { initialize(spec) }.generateKeyPair()
    }

    private companion object {
        const val STORE = "AndroidKeyStore"
        const val ALIAS = "infinitary-phone"
    }
}
