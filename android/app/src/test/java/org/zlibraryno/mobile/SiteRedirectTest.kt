package org.zlibraryno.mobile

import org.junit.Assert.*
import org.junit.Test
import java.time.LocalDate

class SiteRedirectTest {
    private val source = "https://a.example.org"
    private val target = "https://b.example.org"
    private val list = SiteList(5, LocalDate.MAX, mapOf(
        source to "verified", target to "verified",
        "https://paused.example" to "paused", "https://gone.example" to "revoked"
    ), "fixture")

    @Test fun keepsOnlyCanonicalVerifiedOrigins() {
        val offer = MirrorSwitch(source, target, 5)
        assertEquals(offer, list.mirror(source, "//B.example.org:443/private?token=secret#data"))
        assertNull(list.mirror(source, "/home"))
        assertNull(list.mirror("https://unknown.example", target))
        assertFalse(offer.valid(list.copy(version = 6)))
        assertFalse(offer.valid(list.copy(expires = LocalDate.MIN)))
        assertFalse(offer.valid(list.copy(sites = list.sites + (target to "revoked"))))
        assertFalse(offer.copy(from = source + "/").valid(list))
    }

    @Test fun stopsBeforeUnverifiedOrMalformedDestinations() {
        val withUserInfo = java.net.URI("https", "test:fixture", "b.example.org", -1, null, null, null)
        for (location in listOf(null, "", "http://b.example.org", "https://b.example.org:444",
            withUserInfo.toString(), "//@b.example.org", "https:///b.example.org",
            "///b.example.org", "https://b.example.org\\path", "https://b.example.org\n", "https://%62.example.org",
            "https://unknown.example/private?test=secret", "https://paused.example",
            "https://gone.example", "https://b.example.org.evil.example")) {
            val calls = mutableListOf<String>()
            val result = probeRoots(source, { list }) {
                calls.add(it)
                SiteHead(302, location)
            }
            assertEquals(listOf(source), calls)
            assertNull(result.mirror)
            assertFalse(result.label.contains("secret"))
        }
        assertNull(probeRoots("https://unknown.example", { list }) { error("unexpected request") }.mirror)
    }

    @Test fun probesOnlyTheTargetRootAndReportsItsOwnStatus() {
        val calls = mutableListOf<String>()
        val result = probeRoots(source, { list }) {
            calls.add(it)
            if (it == source) SiteHead(307, target + "/login?private#data") else SiteHead(503)
        }
        assertEquals(listOf(source, target), calls)
        assertEquals(MirrorSwitch(source, target, 5), result.mirror)
        assertTrue(result.label.contains("503"))
        assertFalse(result.label.contains("private"))
        assertFalse(result.status.contains(target))
    }

    @Test fun noSwitchOnTlsFailureOrUnreadableSecondRedirect() {
        val failed = probeRoots(source, { list }) {
            if (it == source) SiteHead(302, target) else throw javax.net.ssl.SSLHandshakeException("private")
        }
        assertNull(failed.mirror)
        assertTrue(failed.label.contains("请勿登录"))
        assertFalse(failed.label.contains("private"))
        for (response in listOf(SiteHead(302), SiteHead(302, "http://other.example"), SiteHead(305))) {
            val result = probeRoots(source, { list }) { if (it == source) SiteHead(302, target) else response }
            assertNull(result.mirror)
        }
    }

    @Test fun stopsOnLoopsAndRegistryChanges() {
        var count = 0
        val loop = probeRoots(source, { list }) {
            count++
            SiteHead(301, if (it == source) target else source)
        }
        assertEquals(2, count)
        assertNull(loop.mirror)
        for (changeAt in listOf(source, target)) {
            var current = list
            val result = probeRoots(source, { current }) {
                if (it == changeAt) current = list.copy(version = 6)
                if (it == source) SiteHead(302, target) else SiteHead(200)
            }
            assertNull(result.mirror)
        }
        val same = probeRoots(source, { list }) { SiteHead(302, "/home") }
        assertNull(same.mirror)
        assertTrue(same.label.contains("站内"))
    }
}
