package com.mahasamuha.assistant.accounts

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import com.mahasamuha.assistant.MainActivity

/**
 * Where the authorization server's redirect lands (`com.mahasamuha.assistant.connect:/callback?...`, RFC 8252).
 * It has no screen: it hands the URI to [MainActivity], which brings the app forward over the Custom Tab and posts
 * the response to the gateway with the user's token, then finishes. Anything can fire this intent, so
 * [MainActivity] only accepts a URI [parseConnectRedirect] recognises, and the URI is never logged.
 */
class ConnectDoneActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val redirect = intent?.data?.toString()
        if (redirect != null) {
            startActivity(
                Intent(this, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    .putExtra(EXTRA_CONNECT_REDIRECT, redirect),
            )
        }
        finish()
    }

    companion object {
        const val EXTRA_CONNECT_REDIRECT = "connect_redirect"
    }
}
