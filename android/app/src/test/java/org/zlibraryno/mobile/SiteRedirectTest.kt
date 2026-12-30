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

    @Test fun classificationDoesNotGrantTrustOrChangeSavedAddresses() {
        val grouped = list.copy(kinds = mapOf(source to "redirect", target to "mirror", "https://gone.example" to "mirror"))
        assertEquals(listOf(target, source), grouped.choices())
        assertEquals("待分类", list.typeLabel(source))
        assertEquals("镜像站", grouped.typeLabel(target))
        assertEquals("跳转入口", grouped.typeLabel(source))
        assertNull(grouped.mirror(source, "https://gone.example"))
        assertTrue(grouped.copy(expires = LocalDate.MIN).choices().isEmpty())
    }

    @Test fun manualSelectionCanLeaveARevokedAddressButNeverSelectOne() {
        val old = "https://gone.example"
        val offer = MirrorSwitch(old, target, list.version)
        assertTrue(offer.validSelection(list))
        assertFalse(offer.valid(list))
        assertFalse(offer.validSelection(list.copy(version = list.version + 1)))
        assertFalse(offer.validSelection(list.copy(expires = LocalDate.MIN)))
        for (bad in listOf(old, "https://paused.example", "https://unknown.example", "$target/path", "$target/")) {
            assertFalse(offer.copy(from = source, target = bad).validSelection(list))
        }
    }

    @Test fun retryChecksOriginalSiteAndBookBeforeChangingTheTask() {
        fun book(origin: String) = Book("$origin/book/33", "fixture", "", "EPUB", "$origin/book/33/example")
        val expired = list.copy(expires = LocalDate.MIN)
        assertNull(book(source).siteDownloadProblem(source, list))
        assertNotNull(book(source).siteDownloadProblem(target, list))
        assertNotNull(book(source).siteDownloadProblem(source, expired))
        assertNotNull(book(source).copy(id = "wrong").siteDownloadProblem(source, list))
        assertNull(book(SAMPLE_SITE).siteDownloadProblem(target, expired))
    }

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

    @Test fun webNavigationKeepsAChoiceAfterCancelButNeverOffersUnknownTargets() {
        val path = "/login?session=private#hidden"
        val known = (list.navigationProblem(source, target + path, "GET") as MirrorProblem).redirect
        assertEquals(MirrorSwitch(source, target, 5), known.mirror)
        assertEquals(target, known.target)
        assertFalse(known.label.contains("private"))
        assertEquals(known.label, known.labelFor(list))
        assertFalse(known.labelFor(list.copy(version = 6)).contains("已核验"))
        assertFalse(known.labelFor(list.copy(expires = LocalDate.MIN)).contains("已核验"))
        val unknown = "https://other.example"
        val failure = list.navigationProblem(source, unknown + path, "GET") as MirrorProblem
        assertNull(failure.redirect.mirror)
        assertEquals(unknown, failure.redirect.target)
        assertTrue(failure.redirect.label.contains("未收录"))
        assertFalse(failure.redirect.labelFor(list.copy(version = 6)).contains("未收录"))
        assertFalse(failure.redirect.label.contains("private"))
        assertFalse(failure.hint.contains(unknown))
        assertEquals(listOf(known.mirror), list.alternatives(source, unknown))
        assertTrue(list.alternatives(source, target).isEmpty())
        assertTrue(list.alternatives(unknown, null).isEmpty())
        assertTrue(list.copy(expires = LocalDate.MIN).alternatives(source, null).isEmpty())
        val probe = probeRoots(source, { list }) { SiteHead(301, unknown + path) }
        assertEquals(failure.redirect, probe)
    }

    @Test fun noWebSwitchForFormSubmissionsMalformedOrDisabledSites() {
        assertTrue(list.navigationProblem(source, target, "POST") is BlockedNavigation)
        assertFalse(list.navigationProblem(source, "http://b.example.org", "GET") is MirrorProblem)
        assertFalse(list.navigationProblem(source, "https://%62.example.org", "GET") is MirrorProblem)
        assertFalse(list.navigationProblem("https://other.example", target, "GET") is MirrorProblem)
        for (host in listOf("https://paused.example", "https://gone.example")) {
            val redirect = (list.navigationProblem(source, host, "GET") as MirrorProblem).redirect
            assertNull(redirect.mirror)
            assertFalse(list.alternatives(source, host).any { it.target == host })
        }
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
