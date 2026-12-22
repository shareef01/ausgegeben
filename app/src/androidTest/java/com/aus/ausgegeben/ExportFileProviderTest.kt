package com.aus.ausgegeben

import android.provider.OpenableColumns
import androidx.core.content.FileProvider
import com.aus.ausgegeben.util.ExportUtils
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class ExportFileProviderTest {

    @Test
    fun fileProvider_allowsExportsSubdir() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val dir = File(context.cacheDir, "exports").apply { mkdirs() }
        val file = File(dir, "ausgegeben_export.csv").apply { writeText("date,time\n") }
        val uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            file,
        )
        assertNotNull(uri)
        assertEquals("content", uri.scheme)
    }

    @Test
    fun eachExportGetsItsOwnUriAndKeepsTheDisplayName() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val authority = "${context.packageName}.fileprovider"
        val name = "ausgegeben_export.csv"
        val expired = ExportUtils.createExportFile(context, name)
        assertTrue(expired.setLastModified(1))
        val first = ExportUtils.createExportFile(context, name)
        val second = ExportUtils.createExportFile(context, name)
        try {
            assertFalse(expired.exists())
            assertTrue(first.exists())
            val firstUri = FileProvider.getUriForFile(context, authority, first, name)
            val secondUri = FileProvider.getUriForFile(context, authority, second, name)
            assertNotEquals(firstUri, secondUri)
            context.contentResolver.query(secondUri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)!!.use {
                assertTrue(it.moveToFirst())
                assertEquals(name, it.getString(0))
            }
        } finally {
            first.delete()
            second.delete()
        }
    }

    @Test(expected = IllegalArgumentException::class)
    fun fileProvider_rejectsCacheRoot() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val file = File(context.cacheDir, "not_in_exports.csv").apply { writeText("x") }
        FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            file,
        )
    }
}
