package com.mahasamuha.assistant.sms

/**
 * Google Play allows SEND_SMS only while the app is the default assistant handler (SMS and Call Log
 * permissions policy). The app asks for the permission only while it holds the role, and stops sending as
 * soon as the role is gone, even if the permission is still granted.
 */
fun smsUsable(
    permissionGranted: Boolean,
    assistantRoleHeld: Boolean,
): Boolean = permissionGranted && assistantRoleHeld
