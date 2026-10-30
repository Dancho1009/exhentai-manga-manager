const fs = require('fs/promises')
const path = require('path')
const { randomBytes, createCipheriv, createDecipheriv } = require('crypto')

const createWebSafeStorage = async ({ storePath, key = process.env.CREDENTIAL_ENCRYPTION_KEY } = {}) => {
  let keyBytes
  if (key) {
    if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error('CREDENTIAL_ENCRYPTION_KEY must contain 64 hexadecimal characters')
    keyBytes = Buffer.from(key, 'hex')
  } else {
    await fs.mkdir(storePath, { recursive: true })
    const filename = path.join(storePath, 'credential.key')
    const existing = await fs.readFile(filename).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    keyBytes = existing || randomBytes(32)
    if (!existing) await fs.writeFile(filename, keyBytes, { mode: 0o600, flag: 'wx' })
    if (keyBytes.length !== 32) throw new Error('Invalid credential.key; restore the original key from backup')
  }
  const prefix = Buffer.from('EMM1')
  return {
    isEncryptionAvailable: () => true,
    encryptString: value => {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', keyBytes, iv)
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return Buffer.concat([prefix, iv, cipher.getAuthTag(), ciphertext])
    },
    decryptString: buffer => {
      if (buffer.length < 32 || !buffer.subarray(0, 4).equals(prefix)) throw new Error('Unsupported server credential format; import credentials in Web settings')
      const decipher = createDecipheriv('aes-256-gcm', keyBytes, buffer.subarray(4, 16))
      decipher.setAuthTag(buffer.subarray(16, 32))
      return Buffer.concat([decipher.update(buffer.subarray(32)), decipher.final()]).toString('utf8')
    }
  }
}

module.exports = { createWebSafeStorage }
