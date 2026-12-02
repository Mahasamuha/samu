package com.mahasamuha.assistant.sms

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SmsPolicyTest {
    @Test
    fun usableOnlyWithPermissionAndRole() {
        assertTrue(smsUsable(permissionGranted = true, assistantRoleHeld = true))
    }

    @Test
    fun notUsableWhenRoleLostEvenIfPermissionGranted() {
        assertFalse(smsUsable(permissionGranted = true, assistantRoleHeld = false))
    }

    @Test
    fun notUsableWithoutPermission() {
        assertFalse(smsUsable(permissionGranted = false, assistantRoleHeld = true))
        assertFalse(smsUsable(permissionGranted = false, assistantRoleHeld = false))
    }
}
