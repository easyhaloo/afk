import { platform } from 'node:os';
import { executeCommand, type OAuthSecretStore } from '@afk/runtime/infrastructure/providers';

const macKeychainScript = `
ObjC.import('Foundation');
ObjC.import('Security');
function run(arguments) {
  var query = $.NSMutableDictionary.alloc.init;
  query.setObjectForKey($('genp'), $('class'));
  query.setObjectForKey($(arguments[1]), $('svce'));
  query.setObjectForKey($(arguments[2]), $('acct'));
  var status;
  if (arguments[0] === 'write') {
    var data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    var attributes = $.NSMutableDictionary.alloc.init;
    attributes.setObjectForKey(data, $('v_Data'));
    status = $.SecItemUpdate(query, attributes);
    if (status === -25300) {
      query.setObjectForKey(data, $('v_Data'));
      status = $.SecItemAdd(query, null);
    }
  } else if (arguments[0] === 'read') {
    query.setObjectForKey($.NSNumber.numberWithBool(true), $('r_Data'));
    var found = Ref();
    status = $.SecItemCopyMatching(query, found);
    if (status === -25300) return JSON.stringify({ missing: true });
    if (status === 0) return JSON.stringify({ value: ObjC.unwrap($.NSString.alloc.initWithDataEncoding(ObjC.castRefToObject(found[0]), $.NSUTF8StringEncoding)) });
  } else {
    status = $.SecItemDelete(query);
    if (status === -25300) return JSON.stringify({ missing: true });
  }
  if (status !== 0) throw new Error('Keychain operation failed');
  return JSON.stringify({ ok: true });
}`;

export class ConnectorKeychainStore implements OAuthSecretStore {
  constructor(private readonly service: string, private readonly name: string) {}

  async read(): Promise<string | undefined> {
    if (platform() !== 'darwin') return undefined;
    const result = await executeCommand({
      command: 'osascript',
      args: ['-l', 'JavaScript', '-e', macKeychainScript, 'read', this.service, 'default'],
    });
    const parsed = JSON.parse(result.stdout) as { missing?: boolean; value?: string };
    return parsed.missing ? undefined : parsed.value;
  }

  async write(value: string): Promise<void> {
    if (platform() !== 'darwin') {
      throw new Error(`${this.name} OAuth 凭据存储当前仅支持 macOS 钥匙串。`);
    }
    await executeCommand({
      command: 'osascript',
      args: ['-l', 'JavaScript', '-e', macKeychainScript, 'write', this.service, 'default'],
      input: value,
    });
  }

  async remove(): Promise<void> {
    if (platform() !== 'darwin') return;
    await executeCommand({
      command: 'osascript',
      args: ['-l', 'JavaScript', '-e', macKeychainScript, 'remove', this.service, 'default'],
    });
  }
}
