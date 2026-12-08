#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <webauthn.h>
#include <bcrypt.h>
#include <winternl.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>
#include <sstream>
#include <iomanip>
#include <cstdio>
#include <stdexcept>

#pragma comment(lib, "bcrypt.lib")

static std::vector<BYTE> RandomBytes(ULONG n) {
    std::vector<BYTE> b(n);
    if (BCryptGenRandom(nullptr, b.data(), n, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0)
        throw std::runtime_error("BCryptGenRandom failed");
    return b;
}
static std::string B64Url(const std::vector<BYTE>& in) {
    static const char* t="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    std::string o; unsigned int v=0; int bits=-6;
    for (BYTE c:in) { v=(v<<8)|c; bits+=8; while(bits>=0){o.push_back(t[(v>>bits)&63]);bits-=6;} }
    if(bits>-6)o.push_back(t[((v<<8)>>(bits+8))&63]);
    return o;
}
static void Write(const std::filesystem::path& p,const BYTE* b,size_t n) {
    std::ofstream f(p,std::ios::binary);
    if(!f) throw std::runtime_error("cannot write "+p.string());
    f.write(reinterpret_cast<const char*>(b),static_cast<std::streamsize>(n));
    if(!f) throw std::runtime_error("write failed "+p.string());
}
static void WriteText(const std::filesystem::path& p,const std::string& s) {
    Write(p,reinterpret_cast<const BYTE*>(s.data()),s.size());
}
static std::wstring Utf8ToWide(const std::string& s) {
    int n=MultiByteToWideChar(CP_UTF8,0,s.c_str(),-1,nullptr,0);
    if(n<=1) return {};
    std::wstring w(n,L'\0');
    MultiByteToWideChar(CP_UTF8,0,s.c_str(),-1,w.data(),n);
    w.pop_back();
    return w;
}
static std::string WideToUtf8(PCWSTR w) {
    if(!w)return {};
    int n=WideCharToMultiByte(CP_UTF8,0,w,-1,nullptr,0,nullptr,nullptr);
    if(n<=1)return {};
    std::string s(n,'\0');
    WideCharToMultiByte(CP_UTF8,0,w,-1,s.data(),n,nullptr,nullptr);
    s.pop_back();
    return s;
}
static std::string HrName(HRESULT hr) {
    PCWSTR p=WebAuthNGetErrorName(hr);
    std::ostringstream o;
    o<<"HRESULT=0x"<<std::hex<<std::uppercase<<static_cast<unsigned long>(hr);
    if(p)o<<" ("<<WideToUtf8(p)<<")";
    return o.str();
}
static std::string EscapeJson(const std::string& v) {
    std::string o;
    for(unsigned char c:v) {
        if(c=='\\'||c=='"'){o.push_back('\\');o.push_back(static_cast<char>(c));}
        else if(c=='\n')o+="\\n";
        else if(c=='\r')o+="\\r";
        else if(c=='\t')o+="\\t";
        else if(c<0x20) { char b[7]; std::snprintf(b,sizeof(b),"\\u%04x",c); o+=b; }
        else o.push_back(static_cast<char>(c));
    }
    return o;
}
static std::string ClientJson(const std::string& challenge,const std::string& origin,const char* type) {
    return std::string("{\"type\":\"")+type+"\",\"challenge\":\""+challenge+
        "\",\"origin\":\""+EscapeJson(origin)+"\",\"crossOrigin\":false}";
}
static std::string GetArg(int argc,char**argv,const std::string& key,const std::string& fallback) {
    for(int i=1;i+1<argc;i++) if(std::string(argv[i])==key)return argv[i+1];
    return fallback;
}
static bool HasArg(int argc,char**argv,const std::string& key) {
    for(int i=1;i<argc;i++) if(std::string(argv[i])==key)return true;
    return false;
}
static void Check(HRESULT hr,const char* where) {
    if(FAILED(hr)) {
        std::cerr<<where<<": "<<HrName(hr)<<"\n";
        throw std::runtime_error(where);
    }
}
int main(int argc,char**argv) {
    try {
        RTL_OSVERSIONINFOW vi{}; vi.dwOSVersionInfoSize=sizeof(vi);
        using RtlGetVersionFn=LONG(WINAPI*)(PRTL_OSVERSIONINFOW);
        auto rtl=reinterpret_cast<RtlGetVersionFn>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"),"RtlGetVersion"));
        if(rtl)rtl(&vi);
        SYSTEM_INFO si{}; GetNativeSystemInfo(&si);
        const DWORD apiVersion=WebAuthNGetApiVersionNumber();
        std::cout<<"Windows version: "<<vi.dwMajorVersion<<"."<<vi.dwMinorVersion
                 <<" build "<<vi.dwBuildNumber<<"\n";
        std::cout<<"Architecture code: "<<si.wProcessorArchitecture<<"\n";
        std::cout<<"WebAuthn API version: "<<apiVersion<<"\n";
        if(HasArg(argc,argv,"--info")) return 0;

        const std::string rp=GetArg(argc,argv,"--rp","localhost");
        const std::string origin=GetArg(argc,argv,"--origin","http://localhost");
        const std::filesystem::path out=GetArg(argc,argv,"--out","w0-evidence");
        if(rp.empty()||origin.empty()) throw std::runtime_error("RP ID and Origin must not be empty");
        const std::wstring wrp=Utf8ToWide(rp);
        if(wrp.empty()) throw std::runtime_error("RP ID UTF-8 conversion failed");
        std::filesystem::create_directories(out);
        std::cout<<"RP ID: "<<rp<<"\nOrigin (caller-supplied clientData): "<<origin<<"\n";
        std::cout<<"IMPORTANT: this native caller supplies Origin; that is not proof of trusted origin.\n";
        std::cout<<"MakeCredential: PLATFORM + UV REQUIRED. Complete or cancel the Windows system prompt.\n";

        auto userId=RandomBytes(32);
        auto regChallenge=RandomBytes(32);
        const std::string regJson=ClientJson(B64Url(regChallenge),origin,"webauthn.create");
        const std::wstring rpName=L"JY-CANVAS W0 LOCAL TEST";
        const std::wstring userName=L"w0-test-user";
        const std::wstring userDisplay=L"W0 local test account";

        WEBAUTHN_RP_ENTITY_INFORMATION rpInfo{};
        rpInfo.dwVersion=WEBAUTHN_RP_ENTITY_INFORMATION_CURRENT_VERSION;
        rpInfo.pwszId=wrp.c_str(); rpInfo.pwszName=rpName.c_str();

        WEBAUTHN_USER_ENTITY_INFORMATION userInfo{};
        userInfo.dwVersion=WEBAUTHN_USER_ENTITY_INFORMATION_CURRENT_VERSION;
        userInfo.cbId=static_cast<DWORD>(userId.size()); userInfo.pbId=userId.data();
        userInfo.pwszName=userName.c_str(); userInfo.pwszDisplayName=userDisplay.c_str();

        WEBAUTHN_COSE_CREDENTIAL_PARAMETER param{};
        param.dwVersion=WEBAUTHN_COSE_CREDENTIAL_PARAMETER_CURRENT_VERSION;
        param.pwszCredentialType=WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY;
        param.lAlg=WEBAUTHN_COSE_ALGORITHM_ECDSA_P256_WITH_SHA256;
        WEBAUTHN_COSE_CREDENTIAL_PARAMETERS params{};
        params.cCredentialParameters=1; params.pCredentialParameters=&param;

        WEBAUTHN_CLIENT_DATA regClient{};
        regClient.dwVersion=WEBAUTHN_CLIENT_DATA_CURRENT_VERSION;
        regClient.cbClientDataJSON=static_cast<DWORD>(regJson.size());
        regClient.pbClientDataJSON=reinterpret_cast<PBYTE>(const_cast<char*>(regJson.data()));
        regClient.pwszHashAlgId=WEBAUTHN_HASH_ALGORITHM_SHA_256;

        WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS make{};
        make.dwVersion=WEBAUTHN_AUTHENTICATOR_MAKE_CREDENTIAL_OPTIONS_VERSION_1;
        make.dwTimeoutMilliseconds=120000;
        make.dwAuthenticatorAttachment=WEBAUTHN_AUTHENTICATOR_ATTACHMENT_PLATFORM;
        make.dwUserVerificationRequirement=WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED;
        make.dwAttestationConveyancePreference=WEBAUTHN_ATTESTATION_CONVEYANCE_PREFERENCE_NONE;

        HWND owner=GetConsoleWindow();
        PWEBAUTHN_CREDENTIAL_ATTESTATION att=nullptr;
        HRESULT hr=WebAuthNAuthenticatorMakeCredential(owner,&rpInfo,&userInfo,&params,&regClient,&make,&att);
        Check(hr,"WebAuthNAuthenticatorMakeCredential");
        std::cout<<"Registration HRESULT=0x0 (S_OK)\n";
        if(!att||!att->pbAttestationObject||!att->cbAttestationObject||
           !att->pbCredentialId||!att->cbCredentialId)
            throw std::runtime_error("registration returned incomplete attestation or credential ID");
        std::vector<BYTE> registeredCredentialId(att->pbCredentialId,att->pbCredentialId+att->cbCredentialId);
        Write(out/"attestationObject.bin",att->pbAttestationObject,att->cbAttestationObject);
        Write(out/"registeredCredentialId.bin",registeredCredentialId.data(),registeredCredentialId.size());
        WriteText(out/"registration-clientData.json",regJson);
        WriteText(out/"registration-challenge.txt",B64Url(regChallenge));
        WebAuthNFreeCredentialAttestation(att); att=nullptr;
        std::cout<<"Registration API: SUCCESS; public attestation data exported.\n";

        auto authChallenge=RandomBytes(32);
        const std::string authJson=ClientJson(B64Url(authChallenge),origin,"webauthn.get");
        WEBAUTHN_CLIENT_DATA authClient{};
        authClient.dwVersion=WEBAUTHN_CLIENT_DATA_CURRENT_VERSION;
        authClient.cbClientDataJSON=static_cast<DWORD>(authJson.size());
        authClient.pbClientDataJSON=reinterpret_cast<PBYTE>(const_cast<char*>(authJson.data()));
        authClient.pwszHashAlgId=WEBAUTHN_HASH_ALGORITHM_SHA_256;

        WEBAUTHN_CREDENTIAL allowCredential{};
        allowCredential.dwVersion=WEBAUTHN_CREDENTIAL_CURRENT_VERSION;
        allowCredential.cbId=static_cast<DWORD>(registeredCredentialId.size());
        allowCredential.pbId=registeredCredentialId.data();
        allowCredential.pwszCredentialType=WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY;
        WEBAUTHN_CREDENTIALS allowList{};
        allowList.cCredentials=1; allowList.pCredentials=&allowCredential;

        WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS get{};
        get.dwVersion=WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS_VERSION_1;
        get.CredentialList=allowList;
        get.dwTimeoutMilliseconds=120000;
        get.dwAuthenticatorAttachment=WEBAUTHN_AUTHENTICATOR_ATTACHMENT_PLATFORM;
        get.dwUserVerificationRequirement=WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED;

        std::cout<<"GetAssertion: PLATFORM + UV REQUIRED. Complete or cancel the Windows system prompt.\n";
        PWEBAUTHN_ASSERTION assertion=nullptr;
        hr=WebAuthNAuthenticatorGetAssertion(owner,wrp.c_str(),&authClient,&get,&assertion);
        Check(hr,"WebAuthNAuthenticatorGetAssertion");
        std::cout<<"Assertion HRESULT=0x0 (S_OK)\n";
        if(!assertion||!assertion->pbAuthenticatorData||!assertion->cbAuthenticatorData||
           !assertion->pbSignature||!assertion->cbSignature||!assertion->Credential.pbId||
           !assertion->Credential.cbId)
            throw std::runtime_error("assertion is missing required public fields");

        Write(out/"authenticatorData.bin",assertion->pbAuthenticatorData,assertion->cbAuthenticatorData);
        Write(out/"signature.bin",assertion->pbSignature,assertion->cbSignature);
        Write(out/"credentialId.bin",assertion->Credential.pbId,assertion->Credential.cbId);
        const BYTE* clientBytes=assertion->pbClientDataJSON?assertion->pbClientDataJSON:
            reinterpret_cast<const BYTE*>(authJson.data());
        const size_t clientSize=(assertion->pbClientDataJSON&&assertion->cbClientDataJSON)?
            assertion->cbClientDataJSON:authJson.size();
        Write(out/"assertion-clientData.json",clientBytes,clientSize);
        WriteText(out/"requested-rp-id.txt",rp);
        WriteText(out/"requested-origin.txt",origin);
        WriteText(out/"challenge-for-operator.txt",B64Url(authChallenge));
        WebAuthNFreeAssertion(assertion); assertion=nullptr;

        std::cout<<"Assertion API: SUCCESS; public assertion data exported.\n";
        std::cout<<"Challenge (copy exactly for independent verifier): "<<B64Url(authChallenge)<<"\n";
        std::cout<<"Evidence directory: "<<std::filesystem::absolute(out).string()<<"\n";
        std::cout<<"No private key is exported. No Credential Manager or browser data is read.\n";
        return 0;
    } catch(const std::exception& e) {
        std::cerr<<"FAIL-CLOSED: "<<e.what()<<"\n";
        return 2;
    }
}
