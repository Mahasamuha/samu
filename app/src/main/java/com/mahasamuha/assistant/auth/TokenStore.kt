package com.mahasamuha.assistant.auth

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.AtomicFile
import android.util.Log
import com.mahasamuha.assistant.voice.TAG
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec

/**
 * Stores the serialized AppAuth state (which holds the refresh token) encrypted with AES-GCM under an
 * Android Keystore key. The key is StrongBox-backed when available, otherwise TEE-backed, and usable only
 * by this app. The file sits in credential-encrypted storage, so nothing is readable before the first unlock
 * after boot. The key is deliberately not unlocked-device-bound (2026-12-02): Android's idea of "locked" drifted
 * from the screen's (after a grace-period wake, or with the phone left on), failing sign-in and sessions.
 */
class TokenStore(
    context: Context,
) {
    private val file = AtomicFile(File(context.noBackupFilesDir, "auth_state.bin"))

    fun exists(): Boolean = file.baseFile.exists()

    fun save(plaintext: String) {
        val cipher = Cipher.getInstance(TRANSFORMATION).apply { init(Cipher.ENCRYPT_MODE, key()) }
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val out = file.startWrite()
        try {
            out.write(iv.size)
            out.write(iv)
            out.write(ciphertext)
            file.finishWrite(out)
        } catch (e: Exception) {
            file.failWrite(out)
            throw e
        }
    }

    /** Throws if the key was invalidated or the file was sealed by another key; callers treat both as signed out. */
    fun load(): String? {
        if (!exists()) return null
        val bytes = file.readFully()
        val ivLength = bytes[0].toInt()
        val iv = bytes.copyOfRange(1, 1 + ivLength)
        val cipher =
            Cipher.getInstance(TRANSFORMATION).apply {
                init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
            }
        return String(cipher.doFinal(bytes, 1 + ivLength, bytes.size - 1 - ivLength), Charsets.UTF_8)
    }

    fun clear() {
        file.delete()
    }

    /** For the setup screen: where the key actually lives. */
    fun keySecurityLevel(): String {
        val key = key()
        val info = SecretKeyFactory.getInstance(key.algorithm, KEYSTORE).getKeySpec(key, KeyInfo::class.java) as KeyInfo
        return when (info.securityLevel) {
            KeyProperties.SECURITY_LEVEL_STRONGBOX -> "StrongBox"
            KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT -> "TEE"
            KeyProperties.SECURITY_LEVEL_SOFTWARE -> "software"
            else -> "unknown (${info.securityLevel})"
        }
    }

    @Synchronized
    private fun key(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (keyStore.getKey(KEY_ALIAS, null) as SecretKey?)?.let { return it }
        // The first key was unlocked-device-bound; a stored state sealed with it no longer decrypts, so the
        // person signs in again once.
        if (keyStore.containsAlias(OLD_KEY_ALIAS)) keyStore.deleteEntry(OLD_KEY_ALIAS)
        return try {
            generateKey(strongBox = true)
        } catch (e: StrongBoxUnavailableException) {
            Log.i(TAG, "StrongBox unavailable, using TEE for the token key")
            generateKey(strongBox = false)
        }
    }

    private fun generateKey(strongBox: Boolean): SecretKey {
        val spec =
            KeyGenParameterSpec
                .Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setIsStrongBoxBacked(strongBox)
                .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).apply { init(spec) }.generateKey()
    }

    private companion object {
        const val KEYSTORE = "AndroidKeyStore"
        const val KEY_ALIAS = "auth_state_key_v2"
        const val OLD_KEY_ALIAS = "auth_state_key"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
    }
}
