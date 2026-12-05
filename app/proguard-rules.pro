# R8 rules for release builds (optimization is scoped to library packages in build.gradle.kts).

# Keep library classes in their own packages. With repackaging on, R8 moved Kotlin's multifile facade
# part CollectionsKt__MutableCollectionsJVMKt to the root package while its package-private superclass
# CollectionsKt__IterablesKt stayed in kotlin.collections, so ART refused to load it and the app crashed
# on launch (IllegalAccessError from androidx.startup). Names are still obfuscated; only the package moves are off.
-keeppackagenames kotlin.**,kotlinx.**,androidx.**
