package secrets

// testSigning is a second signing product for the pairing/caching tests. It
// lives only in tests; production now has one minisign product (Sol).
const testSigning ID = "test-signing"

func init() {
	products = append(products, product{
		ID:      testSigning,
		Label:   "Test release signing key",
		PubFile: "test.minisign.pub",
		EnvKey:  []string{"TEST_SIGNING_PK"},
	})
}
