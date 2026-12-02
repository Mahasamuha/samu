package com.mahasamuha.assistant.tools

import android.content.Context
import android.content.ContextWrapper
import com.mahasamuha.assistant.auth.AuthManager
import com.mahasamuha.assistant.calls.PlaceCallTool
import com.mahasamuha.assistant.capabilities.SessionCatalog
import com.mahasamuha.assistant.capabilities.UseCapabilityTool
import com.mahasamuha.assistant.clock.SetAlarmTool
import com.mahasamuha.assistant.clock.SetTimerTool
import com.mahasamuha.assistant.contacts.ContactDirectory
import com.mahasamuha.assistant.contacts.FindContactTool
import com.mahasamuha.assistant.music.MusicControlTool
import com.mahasamuha.assistant.music.PlayMusicTool
import com.mahasamuha.assistant.music.SpeakerDirectory
import com.mahasamuha.assistant.music.Symfonium
import com.mahasamuha.assistant.navigation.NavigateTool
import com.mahasamuha.assistant.navigation.SavedPlaces
import com.mahasamuha.assistant.remote.McpClient
import com.mahasamuha.assistant.sms.SendSmsTool
import com.mahasamuha.assistant.voice.LocationSource
import com.mahasamuha.assistant.weather.WeatherTool
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pins every tool's input schema to the JSON it had before [objectSchema] built it. */
class ToolSchemasTest {
    private class FakeContext : ContextWrapper(null) {
        override fun getApplicationContext(): Context = this
    }

    /** An instance whose constructor never runs, for collaborators the schema doesn't touch. */
    private inline fun <reified T> uninitialized(): T {
        val unsafeClass = Class.forName("sun.misc.Unsafe")
        val unsafe = unsafeClass.getDeclaredField("theUnsafe").apply { isAccessible = true }.get(null)
        return unsafeClass.getMethod("allocateInstance", Class::class.java).invoke(unsafe, T::class.java) as T
    }

    private val noLocation =
        object : LocationSource {
            override suspend fun current() = null

            override suspend fun find(name: String) = null
        }

    private fun actualSchemas(): Map<String, JSONObject> {
        val context = FakeContext()
        val symfonium = Symfonium(context)
        val speakers = SpeakerDirectory(context)
        val mcp = McpClient({ emptyList() }, uninitialized<AuthManager>())
        return listOf(
            SendSmsTool({ _, _ -> error("not called") }, null),
            UseCapabilityTool(uninitialized<SessionCatalog>()),
            NavigateTool(context, SavedPlaces(context), null, {}, {}),
            PlayMusicTool(symfonium, speakers, mcp, {}),
            MusicControlTool(context, symfonium, speakers, {}, {}),
            WeatherTool({ _, _, _, _ -> error("not called") }, noLocation),
            SetAlarmTool(context, {}, {}),
            SetTimerTool(context, {}, {}),
            PlaceCallTool(null, {}, {}, { false }, { null }, {}),
            FindContactTool(uninitialized<ContactDirectory>()),
        ).associate { it.definition.name to it.definition.inputSchema }
    }

    @Test
    fun everyToolSchemaIsUnchanged() {
        val actual = actualSchemas()
        assertEquals(EXPECTED.keys, actual.keys)
        for ((name, expected) in EXPECTED) {
            assertTrue(
                "Schema of $name differs.\nExpected: $expected\nActual: ${actual.getValue(name)}",
                canonical(JSONObject(expected)) == canonical(actual.getValue(name)),
            )
        }
    }

    /** The JSON with object keys sorted, so equal content compares equal whatever the key order. */
    private fun canonical(value: Any?): String =
        when (value) {
            is JSONObject -> {
                value
                    .keys()
                    .asSequence()
                    .sorted()
                    .joinToString(",", "{", "}") { "\"$it\":" + canonical(value.get(it)) }
            }

            is JSONArray -> {
                (0 until value.length()).joinToString(",", "[", "]") { canonical(value.get(it)) }
            }

            else -> {
                JSONObject.quote(value.toString()) + value?.javaClass?.simpleName
            }
        }

    @Test
    fun requiredAndAdditionalPropertiesAreOmittedWhenNotDeclared() {
        val schema = objectSchema(additionalProperties = null) { string("a", "desc") }
        assertEquals(setOf("type", "properties"), schema.keys().asSequence().toSet())
    }

    @Test
    fun requiredKeepsDeclarationOrder() {
        val schema =
            objectSchema {
                string("b", required = true)
                integer("c")
                integer("a", required = true, minimum = 1)
            }
        assertEquals(listOf("b", "a"), (0 until 2).map { schema.getJSONArray("required").getString(it) })
        assertEquals(false, schema.getBoolean("additionalProperties"))
        assertEquals(1, schema.getJSONObject("properties").getJSONObject("a").getInt("minimum"))
    }

    private companion object {
        val EXPECTED =
            mapOf(
                "send_sms" to
                    """{"additionalProperties":false,"properties":{"message":{"description":"The text to send, worded as the user would write it.","type":"string"},"phone_number":{"description":"The recipient's number, from find_contact or as the user said it.","type":"string"}},"required":["phone_number","message"],"type":"object"}""",
                "use_capability" to
                    """{"properties":{"id":{"description":"The capability id, as listed.","type":"string"}},"required":["id"],"type":"object"}""",
                "navigate" to
                    """{"additionalProperties":false,"properties":{"app":{"description":"Omit unless the user names Google Maps.","enum":["waze","google_maps"],"type":"string"},"contact_name":{"description":"To go to a contact's address: the contact's full name as find_contact returned it. Omit otherwise.","type":"string"},"destination":{"description":"Where to, as the user said it: a place or business (\"Costco\"), an address, or exactly \"home\" or \"work\" for the user's saved places. With contact_name, the address type if the user said one (\"work\"), otherwise empty.","type":"string"}},"required":["destination"],"type":"object"}""",
                "play_music" to
                    """{"additionalProperties":false,"properties":{"artist":{"description":"Only if the user said it.","type":"string"},"kind":{"description":"What the user asked for. \"current\" is what's already playing (\"play it in the office\", \"put this on the Sonos\"), with speaker. \"mix\" is only for music without any name (\"play some music\", \"shuffle my library\").","enum":["album","song","artist","playlist","genre","mix","current"],"type":"string"},"name":{"description":"As the user said it. Required unless kind is mix or current.","type":"string"},"speaker":{"description":"A speaker or room the user named, e.g. \"office\"; \"phone\" for this phone. Omit to keep the current output.","type":"string"}},"required":["kind"],"type":"object"}""",
                "music_control" to
                    """{"additionalProperties":false,"properties":{"action":{"description":"What to do.","enum":["play","pause","next","previous","volume_up","volume_down","set_volume","move_to_speaker"],"type":"string"},"speaker":{"description":"For move_to_speaker: the speaker or room the user named, or \"phone\".","type":"string"},"steps":{"description":"For volume_up / volume_down: how many steps, when the user says a number (\"up by 3\"). Omit otherwise.","maximum":10,"minimum":1,"type":"integer"},"volume":{"description":"Percent, for set_volume.","maximum":100,"minimum":0,"type":"integer"}},"required":["action"],"type":"object"}""",
                "get_weather" to
                    """{"additionalProperties":false,"properties":{"day":{"description":"The date asked about, as YYYY-MM-DD, worked out from the current date. Omit it for now, today, or tonight.","format":"date","type":"string"},"end_day":{"description":"The last date of a range, as YYYY-MM-DD, with day as the first.","format":"date","type":"string"},"place":{"description":"A city or place name. Omit it for the user's current location.","type":"string"}},"type":"object"}""",
                "set_alarm" to
                    """{"additionalProperties":false,"properties":{"days":{"description":"Only for a repeating alarm. Omit for a one-time alarm.","items":{"enum":["mon","tue","wed","thu","fri","sat","sun"],"type":"string"},"type":"array"},"hour":{"description":"Hour, 24-hour clock.","maximum":23,"minimum":0,"type":"integer"},"label":{"description":"Only when the user names the alarm, e.g. \"wake up\". Omit otherwise.","type":"string"},"minute":{"maximum":59,"minimum":0,"type":"integer"}},"required":["hour","minute"],"type":"object"}""",
                "set_timer" to
                    """{"additionalProperties":false,"properties":{"duration_seconds":{"description":"Timer length in seconds.","maximum":86400,"minimum":1,"type":"integer"},"label":{"description":"Only when the user names the timer, e.g. \"pasta\". Omit otherwise.","type":"string"}},"required":["duration_seconds"],"type":"object"}""",
                "place_call" to
                    """{"additionalProperties":false,"properties":{"contact_name":{"description":"The contact's full name as find_contact returned it. Omit for a number the user said.","type":"string"},"phone_number":{"description":"The number to call, from find_contact or as the user said it.","type":"string"}},"required":["phone_number"],"type":"object"}""",
                "find_contact" to
                    """{"additionalProperties":false,"properties":{"name":{"description":"The name as the user said it, e.g. \"Sam\" or \"Sam Lee\".","type":"string"}},"required":["name"],"type":"object"}""",
            )
    }
}
