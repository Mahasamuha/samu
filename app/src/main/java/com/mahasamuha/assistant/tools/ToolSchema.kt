package com.mahasamuha.assistant.tools

import org.json.JSONArray
import org.json.JSONObject

/**
 * Builds a tool's JSON Schema `inputSchema`: an object whose properties are declared in [block].
 *
 * `required` is emitted only when a property is declared required, in declaration order.
 * [additionalProperties] is emitted as given, or omitted when null.
 */
fun objectSchema(
    additionalProperties: Boolean? = false,
    block: ObjectSchemaBuilder.() -> Unit,
): JSONObject = ObjectSchemaBuilder().apply(block).build(additionalProperties)

/** The property declarations available inside [objectSchema]. Each takes the property name first. */
class ObjectSchemaBuilder {
    private val properties = JSONObject()
    private val required = JSONArray()

    fun string(
        name: String,
        description: String? = null,
        required: Boolean = false,
        format: String? = null,
    ) = property(name, required) {
        put("type", "string")
        format?.let { put("format", it) }
        description?.let { put("description", it) }
    }

    fun integer(
        name: String,
        description: String? = null,
        required: Boolean = false,
        minimum: Int? = null,
        maximum: Int? = null,
    ) = property(name, required) {
        put("type", "integer")
        minimum?.let { put("minimum", it) }
        maximum?.let { put("maximum", it) }
        description?.let { put("description", it) }
    }

    /** A string limited to [values]. */
    fun enum(
        name: String,
        values: List<String>,
        description: String? = null,
        required: Boolean = false,
    ) = property(name, required) {
        put("type", "string")
        put("enum", JSONArray(values))
        description?.let { put("description", it) }
    }

    /** An array of strings, each one of [values]. */
    fun enumArray(
        name: String,
        values: List<String>,
        description: String? = null,
        required: Boolean = false,
    ) = property(name, required) {
        put("type", "array")
        put("items", JSONObject().put("type", "string").put("enum", JSONArray(values)))
        description?.let { put("description", it) }
    }

    private fun property(
        name: String,
        isRequired: Boolean,
        fill: JSONObject.() -> Unit,
    ) {
        properties.put(name, JSONObject().apply(fill))
        if (isRequired) required.put(name)
    }

    internal fun build(additionalProperties: Boolean?): JSONObject =
        JSONObject()
            .put("type", "object")
            .put("properties", properties)
            .apply {
                if (required.length() > 0) put("required", required)
                additionalProperties?.let { put("additionalProperties", it) }
            }
}
